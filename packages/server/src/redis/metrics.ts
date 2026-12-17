import { metrics, type BatchObservableResult, type MeterProvider } from '@opentelemetry/api';
import type { Redis } from 'ioredis';
import { raceWithTimeout } from './client.ts';

const REDIS_INFO_TIMEOUT_MS = 500;

export interface RedisInfoSnapshot {
  readonly usedMemoryBytes: number;
  readonly maxMemoryBytes: number;
  readonly connectedClients: number;
  readonly totalKeys: number;
}

export interface RedisMetricsClients {
  readonly primary: Pick<Redis, 'status' | 'info' | 'once' | 'off'>;
  readonly pubsub?: Pick<Redis, 'status'>;
}

export interface RedisMetricsHandle {
  stop(): void;
}

function parseNonNegativeNumber(raw: string): number | null {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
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
      usedMemoryBytes = parseNonNegativeNumber(value) ?? usedMemoryBytes;
    } else if (key === 'maxmemory') {
      maxMemoryBytes = parseNonNegativeNumber(value) ?? maxMemoryBytes;
    } else if (key === 'connected_clients') {
      connectedClients = parseNonNegativeNumber(value) ?? connectedClients;
    } else if (/^db\d+$/.test(key)) {
      const match = /(?:^|,)keys=(\d+)/.exec(value);
      if (match?.[1]) {
        totalKeys += parseNonNegativeNumber(match[1]) ?? 0;
      }
    }
  }

  return { usedMemoryBytes, maxMemoryBytes, connectedClients, totalKeys };
}

export function startRedisMetrics(
  scopeName: string,
  clients: RedisMetricsClients,
  provider: MeterProvider = metrics.getMeterProvider(),
): RedisMetricsHandle {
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
        const raw = await raceWithTimeout(clients.primary.info(), REDIS_INFO_TIMEOUT_MS, null);
        if (raw !== null) {
          lastInfo = parseRedisInfo(raw);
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
