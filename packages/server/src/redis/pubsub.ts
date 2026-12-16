import { Redis } from 'ioredis';
import { PIXELS_PUBSUB_CHANNEL } from '../constants.ts';
import type { Logger } from '../logger.ts';

export interface PixelPubSub {
  subscriber: Redis;
  ready: Promise<void>;
  close(): Promise<void>;
}

export function startPixelPubSub(
  redisUrl: string,
  logger: Logger,
  onMessage: (message: string) => void,
): PixelPubSub {
  const subscriber = new Redis(redisUrl, {
    enableReadyCheck: true,
    maxRetriesPerRequest: null,
  });

  subscriber.on('ready', () => {
    logger.info('Redis Pub/Sub subscriber ready');
  });

  subscriber.on('reconnecting', (delayMs: number) => {
    logger.warn({ delayMs }, 'Redis Pub/Sub subscriber reconnecting');
  });

  subscriber.on('error', (err: Error) => {
    logger.error({ err }, 'Redis Pub/Sub subscriber error');
  });

  subscriber.on('message', (channel: string, message: string) => {
    if (channel === PIXELS_PUBSUB_CHANNEL) {
      onMessage(message);
    }
  });

  const ready = (async (): Promise<void> => {
    try {
      await subscriber.subscribe(PIXELS_PUBSUB_CHANNEL);
      logger.info({ channel: PIXELS_PUBSUB_CHANNEL }, 'Subscribed to pixel updates channel');
    } catch (err: unknown) {
      logger.error({ err, channel: PIXELS_PUBSUB_CHANNEL }, 'Failed to subscribe to pixel updates');
    }
  })();

  return {
    subscriber,
    ready,
    async close(): Promise<void> {
      if (subscriber.status === 'ready') {
        await subscriber.quit();
      } else {
        subscriber.disconnect();
      }
    },
  };
}
