import { Redis } from 'ioredis';
import type { Logger } from '../logger.ts';
import { registerWritePixelCommand } from './chunks.ts';

export interface RedisClientOptions {
  label?: string;
  maxRetriesPerRequest?: number | null;
  registerCommands?: boolean;
}

export function createRedisClient(
  redisUrl: string,
  logger: Logger,
  options?: RedisClientOptions,
): Redis {
  const label = options?.label ?? 'Redis client';
  const client = new Redis(redisUrl, {
    enableReadyCheck: true,
    maxRetriesPerRequest:
      options?.maxRetriesPerRequest === undefined ? 3 : options.maxRetriesPerRequest,
  });

  if (options?.registerCommands !== false) {
    registerWritePixelCommand(client);
  }

  client.on('ready', () => {
    logger.info(`${label} ready`);
  });

  client.on('reconnecting', (delayMs: number) => {
    logger.warn({ delayMs }, `${label} reconnecting`);
  });

  client.on('error', (err: Error) => {
    logger.error({ err }, `${label} error`);
  });

  return client;
}

export async function closeRedisClient(client: Redis): Promise<void> {
  if (client.status === 'ready') {
    await client.quit();
  } else {
    client.disconnect();
  }
}

export async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  const safePromise = promise.then(
    (value) => value,
    () => fallback,
  );

  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      safePromise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          resolve(fallback);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
