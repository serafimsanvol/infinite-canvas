import {
  PerformanceObserver,
  constants as perfConstants,
  monitorEventLoopDelay,
  performance,
  type PerformanceEntry,
} from 'node:perf_hooks';
import v8 from 'node:v8';
import { metrics, type BatchObservableResult, type MeterProvider } from '@opentelemetry/api';
import type { Redis } from 'ioredis';

const EVENT_LOOP_RESOLUTION_MS = 20;
const EVENT_LOOP_RESOLUTION_NS = EVENT_LOOP_RESOLUTION_MS * 1_000_000;
const REDIS_INFO_TIMEOUT_MS = 500;

export const DURATION_SECONDS_BUCKETS = [
  0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1,
];

const GC_KIND_NAMES: Readonly<Record<number, string>> = {
  [perfConstants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
  [perfConstants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
  [perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
  [perfConstants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb',
};

export interface MetricCollectorHandle {
  stop(): void;
}

export interface RedisInfoSnapshot {
  readonly usedMemoryBytes: number;
  readonly maxMemoryBytes: number;
  readonly connectedClients: number;
  readonly totalKeys: number;
}

function extractGcKind(entry: PerformanceEntry): number | undefined {
  if (!('detail' in entry)) {
    return undefined;
  }
  const detail: unknown = entry.detail;
  if (typeof detail === 'object' && detail !== null && 'kind' in detail) {
    const kind: unknown = detail.kind;
    return typeof kind === 'number' ? kind : undefined;
  }
  return undefined;
}

export function gcKindToLabel(kind: number | undefined): string {
  if (kind === undefined) {
    return 'other';
  }
  return GC_KIND_NAMES[kind] ?? 'other';
}

export function parseRedisInfo(raw: string): RedisInfoSnapshot {
  let usedMemoryBytes = 0;
  let maxMemoryBytes = 0;
  let connectedClients = 0;
  let totalKeys = 0;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) {
      continue;
    }

    const key = line.slice(0, colonIdx);
    const value = line.slice(colonIdx + 1);

    if (key === 'used_memory') {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed >= 0) {
        usedMemoryBytes = parsed;
      }
    } else if (key === 'maxmemory') {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed >= 0) {
        maxMemoryBytes = parsed;
      }
    } else if (key === 'connected_clients') {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed >= 0) {
        connectedClients = parsed;
      }
    } else if (/^db\d+$/.test(key)) {
      const match = /(?:^|,)keys=(\d+)/.exec(value);
      if (match) {
        const parsed = Number(match[1]);
        if (Number.isFinite(parsed) && parsed >= 0) {
          totalKeys += parsed;
        }
      }
    }
  }

  return { usedMemoryBytes, maxMemoryBytes, connectedClients, totalKeys };
}

function nsDelayToSeconds(rawNs: number): number {
  if (!Number.isFinite(rawNs)) {
    return 0;
  }
  return Math.max(0, (rawNs - EVENT_LOOP_RESOLUTION_NS) / 1e9);
}

export function startRuntimeMetrics(
  scopeName: string,
  provider: MeterProvider = metrics.getMeterProvider(),
): MetricCollectorHandle {
  const meter = provider.getMeter(scopeName);

  const eventLoopDelay = meter.createObservableGauge('nodejs_eventloop_delay', {
    description: 'Node.js event loop delay percentiles in seconds',
    unit: 's',
  });
  const eventLoopUtilization = meter.createObservableGauge('nodejs_eventloop_utilization_ratio', {
    description: 'Node.js event loop utilization ratio (0 to 1)',
  });
  const memoryUsage = meter.createObservableGauge('process_memory_usage', {
    description: 'Node.js process and V8 heap memory usage in bytes',
    unit: 'By',
  });
  const cpuTime = meter.createObservableCounter('process_cpu_time', {
    description: 'Total user and system CPU time spent by the Node.js process',
    unit: 's',
  });
  const activeResources = meter.createObservableGauge('nodejs_active_resources', {
    description: 'Current number of active Node.js handles and requests',
  });
  const gcDuration = meter.createHistogram('nodejs_gc_duration', {
    description: 'Duration of Node.js garbage collection pauses in seconds',
    unit: 's',
    advice: { explicitBucketBoundaries: DURATION_SECONDS_BUCKETS },
  });

  const elDelay = monitorEventLoopDelay({ resolution: EVENT_LOOP_RESOLUTION_MS });
  elDelay.enable();

  let prevElu = performance.eventLoopUtilization();

  const gcObserver = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      gcDuration.record(Math.max(0, entry.duration / 1_000), {
        kind: gcKindToLabel(extractGcKind(entry)),
      });
    }
  });
  gcObserver.observe({ entryTypes: ['gc'] });

  const observables = [eventLoopDelay, eventLoopUtilization, memoryUsage, cpuTime, activeResources];

  const onCollect = (result: BatchObservableResult): void => {
    if (elDelay.count > 0) {
      result.observe(eventLoopDelay, nsDelayToSeconds(elDelay.percentile(50)), { stat: 'p50' });
      result.observe(eventLoopDelay, nsDelayToSeconds(elDelay.percentile(95)), { stat: 'p95' });
      result.observe(eventLoopDelay, nsDelayToSeconds(elDelay.percentile(99)), { stat: 'p99' });
      result.observe(eventLoopDelay, nsDelayToSeconds(elDelay.max), { stat: 'max' });
      elDelay.reset();
    } else {
      result.observe(eventLoopDelay, 0, { stat: 'p50' });
      result.observe(eventLoopDelay, 0, { stat: 'p95' });
      result.observe(eventLoopDelay, 0, { stat: 'p99' });
      result.observe(eventLoopDelay, 0, { stat: 'max' });
    }

    const currentElu = performance.eventLoopUtilization();
    const deltaElu = performance.eventLoopUtilization(currentElu, prevElu);
    prevElu = currentElu;
    const utilization = Number.isFinite(deltaElu.utilization)
      ? Math.min(1, Math.max(0, deltaElu.utilization))
      : 0;
    result.observe(eventLoopUtilization, utilization);

    const mem = process.memoryUsage();
    const heapStats = v8.getHeapStatistics();
    result.observe(memoryUsage, mem.rss, { type: 'rss' });
    result.observe(memoryUsage, mem.heapUsed, { type: 'heap_used' });
    result.observe(memoryUsage, mem.heapTotal, { type: 'heap_total' });
    result.observe(memoryUsage, mem.external, { type: 'external' });
    result.observe(memoryUsage, mem.arrayBuffers, { type: 'array_buffers' });
    result.observe(memoryUsage, heapStats.heap_size_limit, { type: 'heap_limit' });

    const cpu = process.cpuUsage();
    result.observe(cpuTime, cpu.user / 1e6, { mode: 'user' });
    result.observe(cpuTime, cpu.system / 1e6, { mode: 'system' });

    result.observe(activeResources, process.getActiveResourcesInfo().length);
  };

  meter.addBatchObservableCallback(onCollect, observables);

  let stopped = false;
  return {
    stop(): void {
      if (stopped) {
        return;
      }
      stopped = true;
      meter.removeBatchObservableCallback(onCollect, observables);
      elDelay.disable();
      gcObserver.disconnect();
    },
  };
}

export interface RedisMetricsClients {
  readonly primary: Pick<Redis, 'status' | 'info' | 'once' | 'off'>;
  readonly pubsub?: Pick<Redis, 'status'>;
}

async function fetchRedisInfoWithTimeout(
  primary: Pick<Redis, 'info'>,
  timeoutMs: number,
): Promise<RedisInfoSnapshot | null> {
  let timer: NodeJS.Timeout | null = null;
  try {
    const raw = await Promise.race([
      primary.info(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref();
      }),
    ]);
    return raw === null ? null : parseRedisInfo(raw);
  } catch {
    return null;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

export function startRedisMetrics(
  scopeName: string,
  clients: RedisMetricsClients,
  provider: MeterProvider = metrics.getMeterProvider(),
): MetricCollectorHandle {
  const meter = provider.getMeter(scopeName);

  const connectionReady = meter.createObservableGauge('redis_connection_ready', {
    description: 'Whether the Redis client connection is ready (1) or not (0)',
  });
  const memoryUsed = meter.createObservableGauge('redis_memory_used', {
    description: 'Redis used memory in bytes from INFO memory',
    unit: 'By',
  });
  const memoryMax = meter.createObservableGauge('redis_memory_max', {
    description: 'Redis configured maxmemory limit in bytes from INFO memory',
    unit: 'By',
  });
  const connectedClients = meter.createObservableGauge('redis_connected_clients', {
    description: 'Number of client connections to Redis from INFO clients',
  });
  const totalKeys = meter.createObservableGauge('redis_keys', {
    description: 'Total number of keys across Redis databases from INFO keyspace',
  });

  let lastInfo: RedisInfoSnapshot | null = null;
  let inFlightRefresh: Promise<void> | null = null;

  const refreshInfo = (): Promise<void> => {
    if (clients.primary.status !== 'ready') {
      return Promise.resolve();
    }
    if (inFlightRefresh) {
      return inFlightRefresh;
    }

    inFlightRefresh = (async (): Promise<void> => {
      try {
        const snapshot = await fetchRedisInfoWithTimeout(clients.primary, REDIS_INFO_TIMEOUT_MS);
        if (snapshot !== null) {
          lastInfo = snapshot;
        }
      } finally {
        inFlightRefresh = null;
      }
    })();
    return inFlightRefresh;
  };

  const onReady = (): void => {
    void refreshInfo();
  };

  if (clients.primary.status === 'ready') {
    void refreshInfo();
  } else {
    clients.primary.once('ready', onReady);
  }

  const observables = [connectionReady, memoryUsed, memoryMax, connectedClients, totalKeys];

  const onCollect = async (result: BatchObservableResult): Promise<void> => {
    result.observe(connectionReady, clients.primary.status === 'ready' ? 1 : 0, {
      client: 'primary',
    });
    if (clients.pubsub) {
      result.observe(connectionReady, clients.pubsub.status === 'ready' ? 1 : 0, {
        client: 'pubsub',
      });
    }

    await refreshInfo();

    if (lastInfo !== null) {
      result.observe(memoryUsed, lastInfo.usedMemoryBytes);
      result.observe(memoryMax, lastInfo.maxMemoryBytes);
      result.observe(connectedClients, lastInfo.connectedClients);
      result.observe(totalKeys, lastInfo.totalKeys);
    }
  };

  meter.addBatchObservableCallback(onCollect, observables);

  let stopped = false;
  return {
    stop(): void {
      if (stopped) {
        return;
      }
      stopped = true;
      clients.primary.off('ready', onReady);
      meter.removeBatchObservableCallback(onCollect, observables);
    },
  };
}
