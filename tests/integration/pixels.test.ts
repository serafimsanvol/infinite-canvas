import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  INT32_MAX,
  INT32_MIN,
  MAX_JSON_BODY_BYTES,
  apiErrorResponseSchema,
  getPixelColor,
  pixelToChunk,
  pixelWriteResponseSchema,
} from '@infinite-canvas/shared';
import { chunkKey, chunkVersionKey } from '../../packages/server/src/redis/chunks.ts';
import { cooldownKey } from '../../packages/server/src/redis/cooldown.ts';
import { createTestHarness, extractCookiePair, type TestHarness } from './helpers.ts';

describe('POST /api/pixels (Redis integration)', () => {
  let harness: TestHarness;

  before(async () => {
    harness = await createTestHarness({ cooldownMs: 5_000 });
  });

  beforeEach(async () => {
    await harness.flushRedis();
  });

  after(async () => {
    await harness.close();
  });

  it('writes 4-bit pixels at positive and negative coords in Redis and issues player_id cookie', async () => {
    const res1 = await fetch(`${harness.baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 0, y: 0, color: 5 }),
    });
    assert.equal(res1.status, 200);
    const cookieA = extractCookiePair(res1);
    const body1 = pixelWriteResponseSchema.parse(await res1.json());
    assert.deepEqual(body1, { ver: 1, cooldownMs: 5_000 });

    const res2 = await fetch(`${harness.baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: -1, y: -1, color: 14 }),
    });
    assert.equal(res2.status, 200);
    const cookieB = extractCookiePair(res2);
    assert.notEqual(cookieA, cookieB);
    const body2 = pixelWriteResponseSchema.parse(await res2.json());
    assert.deepEqual(body2, { ver: 1, cooldownMs: 5_000 });

    const res3 = await fetch(`${harness.baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 1, y: 0, color: 9 }),
    });
    assert.equal(res3.status, 200);
    const body3 = pixelWriteResponseSchema.parse(await res3.json());
    assert.equal(body3.ver, 2);

    const chunkZeroBuf = await harness.redis.getBuffer(chunkKey(0, 0));
    assert.ok(chunkZeroBuf, 'Expected chunk:{0:0} buffer in Redis');
    const p0 = pixelToChunk(0, 0);
    const p1 = pixelToChunk(1, 0);
    assert.equal(getPixelColor(chunkZeroBuf, p0.lx, p0.ly), 5);
    assert.equal(getPixelColor(chunkZeroBuf, p1.lx, p1.ly), 9);
    assert.equal(await harness.redis.get(chunkVersionKey(0, 0)), '2');

    const negChunkBuf = await harness.redis.getBuffer(chunkKey(-1, -1));
    assert.ok(negChunkBuf, 'Expected chunk:{-1:-1} buffer in Redis');
    const pNeg = pixelToChunk(-1, -1);
    assert.equal(getPixelColor(negChunkBuf, pNeg.lx, pNeg.ly), 14);
    assert.equal(await harness.redis.get(chunkVersionKey(-1, -1)), '1');
  });

  it('enforces per-player cooldown with 429, Retry-After, and retryAfterMs', async () => {
    const first = await fetch(`${harness.baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 3, y: 4, color: 1 }),
    });
    assert.equal(first.status, 200);
    const cookie = extractCookiePair(first);

    const second = await fetch(`${harness.baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ x: 4, y: 4, color: 2 }),
    });
    assert.equal(second.status, 429);
    assert.equal(second.headers.get('set-cookie'), null);

    const retryAfter = Number(second.headers.get('retry-after'));
    assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 5);

    const errBody = apiErrorResponseSchema.parse(await second.json());
    assert.equal(errBody.error, 'Cooldown active');
    assert.ok(
      typeof errBody.retryAfterMs === 'number' &&
        errBody.retryAfterMs >= 1 &&
        errBody.retryAfterMs <= 5_000,
    );

    const otherPlayer = await fetch(`${harness.baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 5, y: 4, color: 3 }),
    });
    assert.equal(otherPlayer.status, 200);
  });

  it('handles 20 parallel POST /api/pixels from one player with exactly 1x 200 and 19x 429', async () => {
    // Obtain a valid signed player cookie from GET /api/stream without consuming cooldown.
    const streamController = new AbortController();
    const streamRes = await fetch(`${harness.baseUrl}/api/stream?minCx=0&maxCx=0&minCy=0&maxCy=0`, {
      signal: streamController.signal,
    });
    assert.equal(streamRes.status, 200);
    const cookie = extractCookiePair(streamRes);
    streamController.abort();

    const responses = await Promise.all(
      Array.from({ length: 20 }, (_unused, index) =>
        fetch(`${harness.baseUrl}/api/pixels`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ x: index, y: 0, color: (index % 15) + 1 }),
        }),
      ),
    );

    const okResponses = responses.filter((res) => res.status === 200);
    const rejectedResponses = responses.filter((res) => res.status === 429);
    assert.equal(okResponses.length, 1);
    assert.equal(rejectedResponses.length, 19);

    await Promise.all(
      rejectedResponses.map(async (rejected) => {
        const retryAfter = Number(rejected.headers.get('retry-after'));
        assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1);
        const errBody = apiErrorResponseSchema.parse(await rejected.json());
        assert.ok(typeof errBody.retryAfterMs === 'number' && errBody.retryAfterMs >= 1);
      }),
    );

    assert.equal(await harness.redis.get(chunkVersionKey(0, 0)), '1');
  });

  it('rolls back cooldown in Redis when the Lua pixel write fails', async () => {
    // Seed chunk:{99:99} with a Redis Hash so BITFIELD fails with WRONGTYPE inside WRITE_PIXEL_SCRIPT.
    await harness.redis.hset(chunkKey(99, 99), 'corrupt', '1');

    const failed = await fetch(`${harness.baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 99 * 128, y: 99 * 128, color: 6 }),
    });
    assert.equal(failed.status, 500);
    const cookie = extractCookiePair(failed);
    const playerId = cookie.slice('player_id='.length).split('.')[0];
    assert.ok(playerId, 'Expected playerId in cookie');

    assert.equal(await harness.redis.exists(cooldownKey(playerId)), 0);

    // Same player can paint a valid chunk immediately because cooldown was rolled back.
    const retried = await fetch(`${harness.baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ x: 2, y: 2, color: 6 }),
    });
    assert.equal(retried.status, 200);
  });

  it('rejects invalid inputs, oversized bodies, and unsupported methods', async () => {
    const invalidBodies = [
      { x: INT32_MAX + 1, y: 0, color: 1 },
      { x: INT32_MIN - 1, y: 0, color: 1 },
      { x: 1.5, y: 0, color: 1 },
      { x: 0, y: 0, color: -1 },
      { x: 0, y: 0, color: 16 },
      { x: '0', y: 0, color: 1 },
      {},
    ];

    await Promise.all(
      invalidBodies.map(async (payload) => {
        const res = await fetch(`${harness.baseUrl}/api/pixels`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(payload)}`);
      }),
    );

    const malformed = await fetch(`${harness.baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"x": 1,',
    });
    assert.equal(malformed.status, 400);

    const oversized = await fetch(`${harness.baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 0, y: 0, color: 1, pad: 'a'.repeat(MAX_JSON_BODY_BYTES) }),
    });
    assert.equal(oversized.status, 413);

    const methodNotAllowed = await fetch(`${harness.baseUrl}/api/pixels`, { method: 'GET' });
    assert.equal(methodNotAllowed.status, 405);
    assert.equal(methodNotAllowed.headers.get('allow'), 'POST');
  });
});

describe('POST /api/pixels cooldown expiration (Redis integration)', () => {
  let harness: TestHarness;

  before(async () => {
    harness = await createTestHarness({ cooldownMs: 120 });
  });

  after(async () => {
    await harness.close();
  });

  it('allows the same player to paint again after Redis PX TTL expires', async () => {
    const first = await fetch(`${harness.baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 10, y: 10, color: 4 }),
    });
    assert.equal(first.status, 200);
    const cookie = extractCookiePair(first);

    const blocked = await fetch(`${harness.baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ x: 11, y: 10, color: 5 }),
    });
    assert.equal(blocked.status, 429);

    await new Promise((resolve) => setTimeout(resolve, 160));

    const allowed = await fetch(`${harness.baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ x: 11, y: 10, color: 5 }),
    });
    assert.equal(allowed.status, 200);
    const body = pixelWriteResponseSchema.parse(await allowed.json());
    assert.equal(body.ver, 2);
  });
});
