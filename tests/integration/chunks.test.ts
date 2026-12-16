import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  CHUNK_COORD_MAX,
  MAX_CHUNKS_PER_REQUEST,
  MAX_JSON_BODY_BYTES,
  chunksResponseSchema,
  decodeBase64Chunk,
  getPixelColor,
  pixelToChunk,
} from '@infinite-canvas/shared';
import { createTestHarness, type TestHarness } from './helpers.ts';

describe('QUERY /api/chunks (Redis integration)', () => {
  let harness: TestHarness;

  before(async () => {
    harness = await createTestHarness({ cooldownMs: 0 });
  });

  beforeEach(async () => {
    await harness.flushRedis();
  });

  after(async () => {
    await harness.close();
  });

  async function paint(x: number, y: number, color: number): Promise<void> {
    const res = await fetch(`${harness.baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x, y, color }),
    });
    assert.equal(res.status, 200);
  }

  it('reads written chunks across positive and negative coordinates and omits empty chunks', async () => {
    await paint(0, 0, 5);
    await paint(127, 127, 12);
    await paint(-1, -1, 14);

    const res = await fetch(`${harness.baseUrl}/api/chunks`, {
      method: 'QUERY',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ minCx: -1, maxCx: 1, minCy: -1, maxCy: 0 }),
    });
    assert.equal(res.status, 200);

    const parsed = chunksResponseSchema.parse(await res.json());
    assert.equal(parsed.chunks.length, 2);

    const byKey = new Map(parsed.chunks.map((chunk) => [`${chunk.cx}:${chunk.cy}`, chunk]));

    const chunkZero = byKey.get('0:0');
    assert.ok(chunkZero, 'Expected chunk 0:0');
    assert.equal(chunkZero.ver, 2);
    const bytesZero = decodeBase64Chunk(chunkZero.data);
    assert.equal(getPixelColor(bytesZero, 0, 0), 5);
    assert.equal(getPixelColor(bytesZero, 127, 127), 12);
    assert.equal(getPixelColor(bytesZero, 1, 0), 0);

    const chunkNeg = byKey.get('-1:-1');
    assert.ok(chunkNeg, 'Expected chunk -1:-1');
    assert.equal(chunkNeg.ver, 1);
    const bytesNeg = decodeBase64Chunk(chunkNeg.data);
    const localNeg = pixelToChunk(-1, -1);
    assert.equal(getPixelColor(bytesNeg, localNeg.lx, localNeg.ly), 14);
  });

  it('skips unchanged chunks via known version map and returns updated chunks after new writes', async () => {
    await paint(0, 0, 3);
    await paint(-1, 0, 7);

    const unchangedRes = await fetch(`${harness.baseUrl}/api/chunks`, {
      method: 'QUERY',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        minCx: -1,
        maxCx: 0,
        minCy: 0,
        maxCy: 0,
        known: { '0:0': 1, '-1:0': 1 },
      }),
    });
    assert.equal(unchangedRes.status, 200);
    assert.deepEqual(chunksResponseSchema.parse(await unchangedRes.json()), { chunks: [] });

    await paint(5, 5, 11);

    const diffRes = await fetch(`${harness.baseUrl}/api/chunks`, {
      method: 'QUERY',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        minCx: -1,
        maxCx: 0,
        minCy: 0,
        maxCy: 0,
        known: { '0:0': 1, '-1:0': 1 },
      }),
    });
    assert.equal(diffRes.status, 200);
    const diff = chunksResponseSchema.parse(await diffRes.json());
    assert.equal(diff.chunks.length, 1);
    assert.equal(diff.chunks[0]?.cx, 0);
    assert.equal(diff.chunks[0]?.cy, 0);
    assert.equal(diff.chunks[0]?.ver, 2);
  });

  it('rejects invalid viewports, oversized bodies, and unsupported methods', async () => {
    const invalidPayloads = [
      { minCx: '0', maxCx: 0, minCy: 0, maxCy: 0 },
      { minCx: 2, maxCx: 1, minCy: 0, maxCy: 0 },
      { minCx: 0, maxCx: MAX_CHUNKS_PER_REQUEST, minCy: 0, maxCy: 0 },
      { minCx: 0, maxCx: 0, minCy: 0, maxCy: CHUNK_COORD_MAX + 1 },
      { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0, known: { '0:0': 0 } },
      { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0, known: { bad: 1 } },
    ];

    await Promise.all(
      invalidPayloads.map(async (payload) => {
        const res = await fetch(`${harness.baseUrl}/api/chunks`, {
          method: 'QUERY',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(payload)}`);
      }),
    );

    const oversized = await fetch(`${harness.baseUrl}/api/chunks`, {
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
    assert.equal(oversized.status, 413);

    await Promise.all(
      ['GET', 'POST'].map(async (method) => {
        const res = await fetch(`${harness.baseUrl}/api/chunks`, { method });
        assert.equal(res.status, 405);
        assert.equal(res.headers.get('allow'), 'QUERY');
      }),
    );
  });
});
