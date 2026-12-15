import { Redis } from 'ioredis';
import type { Logger } from '../logger.ts';

export function createRedisClient(redisUrl: string, logger: Logger): Redis {
  const client = new Redis(redisUrl, {
    enableReadyCheck: true,
    maxRetriesPerRequest: 3,
  });

  client.on('ready', () => {
    logger.info('Redis client ready');
  });

  client.on('reconnecting', (delayMs: number) => {
    logger.warn({ delayMs }, 'Redis client reconnecting');
  });

  client.on('error', (err: Error) => {
    logger.error({ err }, 'Redis client error');
  });

  return client;
}
