import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { sseInitEventSchema, type SseInitEvent } from '@infinite-canvas/shared';
import type { Redis } from 'ioredis';
import pino from 'pino';
import { createApp } from '../../packages/server/src/app.ts';
import { PLAYER_COOKIE_NAME } from '../../packages/server/src/auth/cookie.ts';
import { parseConfig } from '../../packages/server/src/config.ts';
import { createSseHub, type SseHub } from '../../packages/server/src/realtime/sse.ts';
import { createRedisClient } from '../../packages/server/src/redis/client.ts';
import { startPixelPubSub } from '../../packages/server/src/redis/pubsub.ts';

export const TEST_REDIS_URL = process.env.REDIS_TEST_URL ?? 'redis://127.0.0.1:6379/15';

export interface TestHarnessOptions {
  cooldownMs?: number;
  keepaliveMs?: number;
  batchMs?: number;
  readyPingTimeoutMs?: number;
}

export interface TestHarness {
  baseUrl: string;
  redis: Redis;
  sseHub: SseHub;
  setShuttingDown(value: boolean): void;
  flushRedis(): Promise<void>;
  close(): Promise<void>;
}

export async function createTestHarness(options: TestHarnessOptions = {}): Promise<TestHarness> {
  const logger = pino({ enabled: false });
  const config = parseConfig({
    NODE_ENV: 'test',
    REDIS_URL: TEST_REDIS_URL,
    COOLDOWN_MS: String(options.cooldownMs ?? 5_000),
    COOKIE_SECRET: 'integration-test-cookie-secret',
  });

  const redis = createRedisClient(config.redisUrl, logger);
  await redis.flushdb();

  const sseHub = createSseHub({
    keepaliveMs: options.keepaliveMs ?? 0,
    ...(options.batchMs !== undefined ? { batchMs: options.batchMs } : {}),
  });
  const pubsub = startPixelPubSub(config.redisUrl, logger, (event) => {
    sseHub.broadcast(event);
  });
  await pubsub.ready;

  let shuttingDown = false;

  const app = createApp({
    config,
    logger,
    redis,
    sseHub,
    isShuttingDown: () => shuttingDown,
    ...(options.readyPingTimeoutMs !== undefined
      ? { readyPingTimeoutMs: options.readyPingTimeoutMs }
      : {}),
  });
  const server: Server = await new Promise((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started));
  });

  const address = server.address();
  assert.ok(address && typeof address === 'object', 'Expected TCP server address');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    redis,
    sseHub,
    setShuttingDown(value: boolean): void {
      shuttingDown = value;
    },
    async flushRedis(): Promise<void> {
      await redis.flushdb();
    },
    async close(): Promise<void> {
      sseHub.closeAll();
      server.closeIdleConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
      await Promise.allSettled([pubsub.close(), redis.quit()]);
    },
  };
}

export function extractCookiePair(res: Response): string {
  const header = res.headers.get('set-cookie');
  assert.ok(header, 'Expected Set-Cookie header');
  const pair = header.split(';')[0];
  assert.ok(pair && pair.startsWith(`${PLAYER_COOKIE_NAME}=`), `Unexpected Set-Cookie: ${header}`);
  return pair;
}

export interface SseTestClient {
  response: Response;
  cookiePair: string | null;
  init: SseInitEvent;
  nextFrame(timeoutMs?: number): Promise<string | null>;
  expectNoFrame(durationMs?: number): Promise<void>;
  close(): Promise<void>;
}

export async function openSseClient(url: string, cookie?: string): Promise<SseTestClient> {
  const controller = new AbortController();
  const headers: Record<string, string> = {};
  if (cookie) {
    headers.cookie = cookie;
  }

  const response = await fetch(url, {
    headers,
    signal: controller.signal,
  });
  assert.equal(response.status, 200, `Expected 200 from SSE endpoint, got ${response.status}`);
  assert.ok(response.body, 'Expected SSE response body');

  const rawCookie = response.headers.get('set-cookie');
  const cookiePair = rawCookie ? (rawCookie.split(';')[0] ?? null) : null;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let ended = false;

  const readOneFrame = async (): Promise<string | null> => {
    const idx = buffer.indexOf('\n\n');
    if (idx !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      return frame;
    }

    if (ended) {
      return null;
    }

    const { done, value } = await reader.read();
    if (done) {
      ended = true;
      if (buffer.length > 0) {
        const remaining = buffer;
        buffer = '';
        return remaining;
      }
      return null;
    }
    buffer += decoder.decode(value, { stream: true });
    return readOneFrame();
  };

  let pendingRead: Promise<string | null> | null = null;

  const nextFrame = async (timeoutMs = 2_000): Promise<string | null> => {
    pendingRead ??= readOneFrame().finally(() => {
      pendingRead = null;
    });

    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        pendingRead,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Timed out waiting for SSE frame after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  };

  const expectNoFrame = async (durationMs = 150): Promise<void> => {
    pendingRead ??= readOneFrame().finally(() => {
      pendingRead = null;
    });

    let timer: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race<
        { readonly timedOut: false; readonly frame: string | null } | { readonly timedOut: true }
      >([
        pendingRead.then((frame) => ({ timedOut: false, frame })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true }), durationMs);
        }),
      ]);
      if (!outcome.timedOut) {
        assert.fail(`Expected no SSE frame within ${durationMs}ms, but received: ${outcome.frame}`);
      }
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  };

  const initFrame = await nextFrame();
  assert.ok(initFrame, 'Expected init SSE frame');
  const lines = initFrame.split('\n');
  assert.equal(lines[0], 'event: init');
  const dataLine = lines[1] ?? '';
  assert.ok(dataLine.startsWith('data: '), `Unexpected init data line: ${dataLine}`);
  const init = sseInitEventSchema.parse(JSON.parse(dataLine.slice('data: '.length)));

  return {
    response,
    cookiePair,
    init,
    nextFrame,
    expectNoFrame,
    async close(): Promise<void> {
      controller.abort();
      try {
        await reader.cancel();
      } catch {
        // Ignore abort cancellation errors during teardown.
      }
    },
  };
}
