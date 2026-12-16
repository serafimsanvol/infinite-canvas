import { chunkId } from '@infinite-canvas/shared';
import type { Redis } from 'ioredis';
import { PIXELS_PUBSUB_CHANNEL } from '../constants.ts';
import type { Logger } from '../logger.ts';
import { closeRedisClient, createRedisClient } from './client.ts';

const PUBSUB_PIXEL_FIELD_COUNT = 7;

export interface PixelBroadcast {
  readonly chunkId: string;
  readonly sseData: string;
  readonly placedAtUs: number | null;
}

export function parsePubSubPixelMessage(message: string): PixelBroadcast | null {
  const parts = message.split(',');
  if (parts.length !== PUBSUB_PIXEL_FIELD_COUNT) {
    return null;
  }

  const [, , , rawCx, rawCy, , rawPlacedAt] = parts;
  if (!rawCx || !rawCy) {
    return null;
  }

  const cx = Number(rawCx);
  const cy = Number(rawCy);
  if (!Number.isInteger(cx) || !Number.isInteger(cy)) {
    return null;
  }

  const parsedTs = Number(rawPlacedAt);
  const placedAtUs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : null;
  const lastComma = message.lastIndexOf(',');

  return {
    chunkId: chunkId(cx, cy),
    sseData: message.slice(0, lastComma),
    placedAtUs,
  };
}

export interface PixelPubSub {
  subscriber: Redis;
  ready: Promise<void>;
  close(): Promise<void>;
}

export function startPixelPubSub(
  redisUrl: string,
  logger: Logger,
  onBroadcast: (event: PixelBroadcast) => void,
): PixelPubSub {
  const subscriber = createRedisClient(redisUrl, logger, {
    label: 'Redis Pub/Sub subscriber',
    maxRetriesPerRequest: null,
    registerCommands: false,
  });

  subscriber.on('message', (channel: string, message: string) => {
    if (channel !== PIXELS_PUBSUB_CHANNEL) {
      return;
    }
    const parsed = parsePubSubPixelMessage(message);
    if (!parsed) {
      logger.warn({ message }, 'Ignoring malformed pixel update message');
      return;
    }
    onBroadcast(parsed);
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
    close(): Promise<void> {
      return closeRedisClient(subscriber);
    },
  };
}
