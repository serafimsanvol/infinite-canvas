import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it, mock } from 'node:test';
import { Redis } from 'ioredis';
import pino from 'pino';
import { createApp } from '../../src/app.ts';
import { parseConfig } from '../../src/config.ts';
import {
  INT32_MAX,
  INT32_MIN,
  MAX_JSON_BODY_BYTES,
  PIXELS_PUBSUB_CHANNEL,
} from '../../src/constants.ts';
import { WRITE_PIXEL_SCRIPT } from '../../src/redis/chunks.ts';

describe('POST /api/pixels', () => {
  let server: Server;
  let baseUrl: string;
  let redis: Redis;
  let calls: Array<Array<string | number>> = [];
  let nextVer = 0;

  before(async () => {
    redis = new Redis({ lazyConnect: true });
    redis.defineCommand('writePixel', {
      numberOfKeys: 2,
      lua: WRITE_PIXEL_SCRIPT,
    });

    mock.method(redis, 'writePixel', async (...args: Array<string | number>) => {
      calls.push(args);
      nextVer += 1;
      return nextVer;
    });

    const app = createApp({
      config: parseConfig({ COOLDOWN_MS: '5000' }),
      logger: pino({ enabled: false }),
      redis,
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP server address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    mock.restoreAll();
    redis.disconnect();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  });

  it('writes pixels at positive and negative coordinates and returns version and cooldownMs', async () => {
    calls = [];
    nextVer = 0;

    const first = await fetch(`${baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 0, y: 0, color: 5 }),
    });

    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ver: 1, cooldownMs: 5000 });

    const second = await fetch(`${baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: -1, y: -1, color: 15 }),
    });

    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), { ver: 2, cooldownMs: 5000 });

    assert.deepEqual(calls, [
      ['chunk:{0:0}', 'cver:{0:0}', 0, 5, PIXELS_PUBSUB_CHANNEL, 0, 0, 0, 0],
      ['chunk:{-1:-1}', 'cver:{-1:-1}', 16_383, 15, PIXELS_PUBSUB_CHANNEL, -1, -1, -1, -1],
    ]);
  });

  it('rejects invalid coordinates, colors, missing body, and malformed JSON with 400', async () => {
    const cases: Array<RequestInit> = [
      { method: 'POST' },
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{invalid-json',
      },
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ x: 1.5, y: 0, color: 3 }),
      },
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ x: '0', y: 0, color: 3 }),
      },
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ x: INT32_MAX + 1, y: 0, color: 3 }),
      },
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ x: INT32_MIN - 1, y: 0, color: 3 }),
      },
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ x: 0, y: 0, color: -1 }),
      },
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ x: 0, y: 0, color: 16 }),
      },
    ];

    const responses = await Promise.all(cases.map((init) => fetch(`${baseUrl}/api/pixels`, init)));
    for (const res of responses) {
      assert.equal(res.status, 400);
    }
  });

  it('rejects payloads exceeding MAX_JSON_BODY_BYTES with 413', async () => {
    const res = await fetch(`${baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        x: 0,
        y: 0,
        color: 3,
        pad: 'x'.repeat(MAX_JSON_BODY_BYTES),
      }),
    });

    assert.equal(res.status, 413);
  });

  it('returns 405 with Allow: POST for unsupported methods', async () => {
    const responses = await Promise.all(
      ['GET', 'PUT'].map((method) => fetch(`${baseUrl}/api/pixels`, { method })),
    );
    for (const res of responses) {
      assert.equal(res.status, 405);
      assert.equal(res.headers.get('allow'), 'POST');
    }
  });
});
