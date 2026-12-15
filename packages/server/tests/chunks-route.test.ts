import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import {
  CHUNK_COORD_MAX,
  MAX_CHUNKS_PER_REQUEST,
  MAX_JSON_BODY_BYTES,
} from '@infinite-canvas/shared';
import { Redis } from 'ioredis';
import pino from 'pino';
import { createApp } from '../src/app.ts';
import { parseConfig } from '../src/config.ts';
import { chunkKey, chunkVersionKey } from '../src/redis/chunks.ts';

describe('Redis chunk key helpers', () => {
  it('builds hash-tagged Redis chunk and version keys', () => {
    assert.equal(chunkKey(-2, 5), 'chunk:{-2:5}');
    assert.equal(chunkVersionKey(-2, 5), 'cver:{-2:5}');
  });
});

describe('QUERY /api/chunks', () => {
  let server: Server;
  let baseUrl: string;
  let redis: Redis;
  let bufferFetchCount = 0;

  const versions = new Map<string, string>([
    ['cver:{0:0}', '7'],
    ['cver:{-1:0}', '3'],
  ]);
  const buffers = new Map<string, Buffer>([
    ['chunk:{0:0}', Buffer.from([0x5e, 0x00])],
    ['chunk:{-1:0}', Buffer.from([0xab, 0xcd])],
  ]);

  before(async () => {
    redis = new Redis({ lazyConnect: true });

    mock.method(redis, 'mget', async (...keys: Array<string | Buffer>) =>
      keys.map((key) => versions.get(String(key)) ?? null),
    );
    mock.method(redis, 'mgetBuffer', async (...keys: Array<string | Buffer>) => {
      bufferFetchCount += 1;
      return keys.map((key) => buffers.get(String(key)) ?? null);
    });

    const app = createApp({
      config: parseConfig({}),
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

  beforeEach(() => {
    bufferFetchCount = 0;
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

  it('returns matching chunks for a valid JSON body', async () => {
    const res = await fetch(`${baseUrl}/api/chunks`, {
      method: 'QUERY',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ minCx: 0, maxCx: 1, minCy: 0, maxCy: 0 }),
    });

    assert.equal(res.status, 200);
    assert.equal(bufferFetchCount, 1);
    assert.deepEqual(await res.json(), {
      chunks: [
        {
          cx: 0,
          cy: 0,
          ver: 7,
          data: Buffer.from([0x5e, 0x00]).toString('base64'),
        },
      ],
    });
  });

  it('skips unchanged chunks and avoids fetching chunk buffers when all are known', async () => {
    const allKnown = await fetch(`${baseUrl}/api/chunks`, {
      method: 'QUERY',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        minCx: -1,
        maxCx: 0,
        minCy: 0,
        maxCy: 0,
        known: { '0:0': 7, '-1:0': 3 },
      }),
    });

    assert.equal(allKnown.status, 200);
    assert.deepEqual(await allKnown.json(), { chunks: [] });
    assert.equal(bufferFetchCount, 0);

    const partialKnown = await fetch(`${baseUrl}/api/chunks`, {
      method: 'QUERY',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        minCx: -1,
        maxCx: 0,
        minCy: 0,
        maxCy: 0,
        known: { '0:0': 6, '-1:0': 4 },
      }),
    });

    assert.equal(partialKnown.status, 200);
    assert.equal(bufferFetchCount, 1);
    assert.deepEqual(await partialKnown.json(), {
      chunks: [
        {
          cx: 0,
          cy: 0,
          ver: 7,
          data: Buffer.from([0x5e, 0x00]).toString('base64'),
        },
      ],
    });
  });

  it('rejects string coordinates, missing body, oversized viewports, and invalid known maps with 400', async () => {
    const oversizedKnown = Object.fromEntries(
      Array.from({ length: MAX_CHUNKS_PER_REQUEST + 1 }, (_, i) => [`${i}:0`, 1]),
    );

    const cases: Array<RequestInit> = [
      {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ minCx: '0', maxCx: '0', minCy: '0', maxCy: '0' }),
      },
      {
        method: 'QUERY',
      },
      {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ minCx: 0, maxCx: 5, minCy: 0, maxCy: 6 }),
      },
      {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ minCx: 2, maxCx: 1, minCy: 0, maxCy: 0 }),
      },
      {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ minCx: 0, maxCx: 0, minCy: 0, maxCy: 0, known: { bad: 1 } }),
      },
      {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ minCx: 0, maxCx: 0, minCy: 0, maxCy: 0, known: { '01:0': 1 } }),
      },
      {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          minCx: 0,
          maxCx: 0,
          minCy: 0,
          maxCy: 0,
          known: { [`${CHUNK_COORD_MAX + 1}:0`]: 1 },
        }),
      },
      {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ minCx: 0, maxCx: 0, minCy: 0, maxCy: 0, known: { '0:0': 0 } }),
      },
      {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ minCx: 0, maxCx: 0, minCy: 0, maxCy: 0, known: { '0:0': 1.5 } }),
      },
      {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          minCx: 0,
          maxCx: 0,
          minCy: 0,
          maxCy: 0,
          known: oversizedKnown,
        }),
      },
    ];

    const responses = await Promise.all(cases.map((init) => fetch(`${baseUrl}/api/chunks`, init)));
    for (const res of responses) {
      assert.equal(res.status, 400);
    }
  });

  it('rejects payloads exceeding MAX_JSON_BODY_BYTES with 413', async () => {
    const res = await fetch(`${baseUrl}/api/chunks`, {
      method: 'QUERY',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        minCx: 0,
        maxCx: 0,
        minCy: 0,
        maxCy: 0,
        pad: 'x'.repeat(MAX_JSON_BODY_BYTES),
      }),
    });

    assert.equal(res.status, 413);
  });

  it('returns 405 with Allow: QUERY for GET and POST requests', async () => {
    const responses = await Promise.all(
      ['GET', 'POST'].map((method) => fetch(`${baseUrl}/api/chunks`, { method })),
    );
    for (const res of responses) {
      assert.equal(res.status, 405);
      assert.equal(res.headers.get('allow'), 'QUERY');
    }
  });
});
