import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import pino from 'pino';
import { parseConfig } from '../../src/config.ts';
import { MAX_JSON_BODY_BYTES } from '../../src/constants.ts';
import { createApp } from '../../src/server.ts';

describe('QUERY /api/chunks', () => {
  let server: Server;
  let baseUrl: string;
  let redis: Redis;

  const versions = new Map<string, string>([['cver:{0:0}', '7']]);
  const buffers = new Map<string, Buffer>([['chunk:{0:0}', Buffer.from([0x5e, 0x00])]]);

  before(async () => {
    redis = new Redis({ lazyConnect: true });

    mock.method(redis, 'mget', async (...keys: Array<string | Buffer>) =>
      keys.map((key) => versions.get(String(key)) ?? null),
    );
    mock.method(redis, 'mgetBuffer', async (...keys: Array<string | Buffer>) =>
      keys.map((key) => buffers.get(String(key)) ?? null),
    );

    const app = createApp({
      config: parseConfig({}),
      logger: pino({ enabled: false }),
      redis,
      publicDir: fileURLToPath(new URL('../../public', import.meta.url)),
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

  it('returns matching chunks for a valid JSON body', async () => {
    const res = await fetch(`${baseUrl}/api/chunks`, {
      method: 'QUERY',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ minCx: 0, maxCx: 1, minCy: 0, maxCy: 0 }),
    });

    assert.equal(res.status, 200);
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

  it('rejects string coordinates, missing body, and oversized viewports with 400', async () => {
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
