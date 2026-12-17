import {
  PerformanceObserver,
  constants as perfConstants,
  monitorEventLoopDelay,
  performance,
  type PerformanceEntry,
} from 'node:perf_hooks';
import v8 from 'node:v8';
import { metrics, type BatchObservableResult, type MeterProvider } from '@opentelemetry/api';

const EVENT_LOOP_RESOLUTION_MS = 20;
const EVENT_LOOP_RESOLUTION_NS = EVENT_LOOP_RESOLUTION_MS * 1_000_000;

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
    const hasSamples = elDelay.count > 0;
    const delayStats: ReadonlyArray<readonly [string, number]> = [
      ['p50', hasSamples ? nsDelayToSeconds(elDelay.percentile(50)) : 0],
      ['p95', hasSamples ? nsDelayToSeconds(elDelay.percentile(95)) : 0],
      ['p99', hasSamples ? nsDelayToSeconds(elDelay.percentile(99)) : 0],
      ['max', hasSamples ? nsDelayToSeconds(elDelay.max) : 0],
    ];
    for (const [stat, value] of delayStats) {
      result.observe(eventLoopDelay, value, { stat });
    }
    if (hasSamples) {
      elDelay.reset();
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
