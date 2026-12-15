import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { Redis } from 'ioredis';
import pino from 'pino';
import { createApp } from '../../src/app.ts';
import { PLAYER_COOKIE_NAME } from '../../src/auth/cookie.ts';
import { parseConfig } from '../../src/config.ts';
import { MAX_JSON_BODY_BYTES } from '../../src/constants.ts';
import { createSseHub, type SseHub } from '../../src/realtime/sse.ts';

function extractCookiePair(res: Response): string {
  const header = res.headers.get('set-cookie');
  assert.ok(header, 'Expected Set-Cookie header');
  const pair = header.split(';')[0];
  assert.ok(pair && pair.startsWith(`${PLAYER_COOKIE_NAME}=`), `Unexpected Set-Cookie: ${header}`);
  return pair;
}

async function readEventFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
  bufferRef: { value: string },
): Promise<string> {
  const idx = bufferRef.value.indexOf('\n\n');
  if (idx !== -1) {
    const frame = bufferRef.value.slice(0, idx);
    bufferRef.value = bufferRef.value.slice(idx + 2);
    return frame;
  }

  const { done, value } = await reader.read();
  if (done) {
    throw new Error('SSE stream ended unexpectedly');
  }
  bufferRef.value += decoder.decode(value, { stream: true });
  return readEventFrame(reader, decoder, bufferRef);
}

describe('/api/stream routes', () => {
  let server: Server;
  let baseUrl: string;
  let redis: Redis;
  let sseHub: SseHub;

  before(async () => {
    redis = new Redis({ lazyConnect: true });
    const logger = pino({ enabled: false });
    sseHub = createSseHub(logger, { keepaliveMs: 0 });

    const app = createApp({
      config: parseConfig({ COOLDOWN_MS: '5000' }),
      logger,
      redis,
      sseHub,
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
    sseHub.closeAll();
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

  it('streams init event, issues cookie, updates viewport in place, and enforces owner auth', async () => {
    const controller = new AbortController();
    const streamRes = await fetch(`${baseUrl}/api/stream?minCx=0&maxCx=0&minCy=0&maxCy=0`, {
      signal: controller.signal,
    });

    assert.equal(streamRes.status, 200);
    assert.equal(streamRes.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const ownerCookie = extractCookiePair(streamRes);
    assert.ok(streamRes.body);

    const reader = streamRes.body.getReader();
    const decoder = new TextDecoder();
    const bufferRef = { value: '' };

    try {
      const initFrame = await readEventFrame(reader, decoder, bufferRef);
      const lines = initFrame.split('\n');
      assert.equal(lines[0], 'event: init');
      const dataLine = lines[1];
      assert.ok(dataLine && dataLine.startsWith('data: '));
      const initData: unknown = JSON.parse(dataLine.slice('data: '.length));
      assert.ok(
        typeof initData === 'object' &&
          initData !== null &&
          'clientId' in initData &&
          typeof initData.clientId === 'string' &&
          'cooldownMs' in initData &&
          initData.cooldownMs === 5_000,
      );
      const { clientId } = initData;

      // Missing cookie -> 401
      const unauthRes = await fetch(`${baseUrl}/api/stream/${clientId}/viewport`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ minCx: 1, maxCx: 1, minCy: 0, maxCy: 0 }),
      });
      assert.equal(unauthRes.status, 401);
      assert.equal(unauthRes.headers.get('set-cookie'), null);

      // Different player -> 404 (acquire a second player's cookie via a second SSE stream)
      const otherController = new AbortController();
      const otherStream = await fetch(`${baseUrl}/api/stream?minCx=0&maxCx=0&minCy=0&maxCy=0`, {
        signal: otherController.signal,
      });
      const otherCookie = extractCookiePair(otherStream);
      otherController.abort();

      const wrongOwnerRes = await fetch(`${baseUrl}/api/stream/${clientId}/viewport`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: otherCookie },
        body: JSON.stringify({ minCx: 1, maxCx: 1, minCy: 0, maxCy: 0 }),
      });
      assert.equal(wrongOwnerRes.status, 404);

      // Unknown clientId -> 404
      const unknownRes = await fetch(`${baseUrl}/api/stream/nonexistent/viewport`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: ownerCookie },
        body: JSON.stringify({ minCx: 1, maxCx: 1, minCy: 0, maxCy: 0 }),
      });
      assert.equal(unknownRes.status, 404);

      // Valid owner viewport update -> 204
      const updateRes = await fetch(`${baseUrl}/api/stream/${clientId}/viewport`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: ownerCookie },
        body: JSON.stringify({ minCx: 2, maxCx: 2, minCy: 0, maxCy: 0 }),
      });
      assert.equal(updateRes.status, 204);

      // Broadcast outside new viewport should be skipped; broadcast inside should arrive
      sseHub.broadcast('0,0,5,0,0,1');
      sseHub.broadcast('260,5,9,2,0,1');

      const pixelFrame = await readEventFrame(reader, decoder, bufferRef);
      assert.equal(pixelFrame, 'data: 260,5,9,2,0,1');
    } finally {
      controller.abort();
      await reader.cancel().catch(() => {});
    }
  });

  it('rejects invalid query params on GET /api/stream with 400', async () => {
    const urls = [
      `${baseUrl}/api/stream`,
      `${baseUrl}/api/stream?minCx=0&maxCx=0&minCy=0`,
      `${baseUrl}/api/stream?minCx=&maxCx=0&minCy=0&maxCy=0`,
      `${baseUrl}/api/stream?minCx=abc&maxCx=0&minCy=0&maxCy=0`,
      `${baseUrl}/api/stream?minCx=1.5&maxCx=2&minCy=0&maxCy=0`,
      `${baseUrl}/api/stream?minCx=2&maxCx=1&minCy=0&maxCy=0`,
      `${baseUrl}/api/stream?minCx=0&maxCx=5&minCy=0&maxCy=6`,
    ];

    const responses = await Promise.all(urls.map((url) => fetch(url)));
    for (const res of responses) {
      assert.equal(res.status, 400);
    }
  });

  it('rejects invalid and oversized bodies on PUT /viewport', async () => {
    const controller = new AbortController();
    const streamRes = await fetch(`${baseUrl}/api/stream?minCx=0&maxCx=0&minCy=0&maxCy=0`, {
      signal: controller.signal,
    });
    const cookie = extractCookiePair(streamRes);
    controller.abort();

    const invalidRes = await fetch(`${baseUrl}/api/stream/any-id/viewport`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ minCx: 0, maxCx: 5, minCy: 0, maxCy: 6 }),
    });
    assert.equal(invalidRes.status, 400);

    const oversizedRes = await fetch(`${baseUrl}/api/stream/any-id/viewport`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        minCx: 0,
        maxCx: 0,
        minCy: 0,
        maxCy: 0,
        pad: 'x'.repeat(MAX_JSON_BODY_BYTES),
      }),
    });
    assert.equal(oversizedRes.status, 413);
  });

  it('returns 405 with proper Allow headers for unsupported methods', async () => {
    const streamPost = await fetch(`${baseUrl}/api/stream`, { method: 'POST' });
    assert.equal(streamPost.status, 405);
    assert.equal(streamPost.headers.get('allow'), 'GET');

    const viewportGet = await fetch(`${baseUrl}/api/stream/abc/viewport`, { method: 'GET' });
    assert.equal(viewportGet.status, 405);
    assert.equal(viewportGet.headers.get('allow'), 'PUT');
  });
});
