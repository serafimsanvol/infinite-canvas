import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CHUNK_BYTE_LENGTH,
  CHUNK_COORD_MAX,
  CHUNK_COORD_MIN,
  INT32_MAX,
  INT32_MIN,
  apiErrorResponseSchema,
  chunkId,
  chunksResponseSchema,
  colorSchema,
  decodeBase64Chunk,
  getPixelColor,
  int32Schema,
  parseSsePixelBatch,
  parseSsePixelMessage,
  pixelToChunk,
  pixelWriteResponseSchema,
  setPixelColor,
  sseInitEventSchema,
  viewportBoundsSchema,
} from '../src/index.ts';

describe('pixelToChunk', () => {
  it('maps positive, negative, and int32 boundary coordinates correctly', () => {
    assert.deepEqual(pixelToChunk(0, 0), { cx: 0, cy: 0, lx: 0, ly: 0, bitIndex: 0 });
    assert.deepEqual(pixelToChunk(127, 127), { cx: 0, cy: 0, lx: 127, ly: 127, bitIndex: 16_383 });
    assert.deepEqual(pixelToChunk(128, 128), { cx: 1, cy: 1, lx: 0, ly: 0, bitIndex: 0 });
    assert.deepEqual(pixelToChunk(-1, -1), { cx: -1, cy: -1, lx: 127, ly: 127, bitIndex: 16_383 });
    assert.deepEqual(pixelToChunk(-128, -128), { cx: -1, cy: -1, lx: 0, ly: 0, bitIndex: 0 });
    assert.deepEqual(pixelToChunk(-129, -129), {
      cx: -2,
      cy: -2,
      lx: 127,
      ly: 127,
      bitIndex: 16_383,
    });
    assert.deepEqual(pixelToChunk(INT32_MIN, INT32_MIN), {
      cx: CHUNK_COORD_MIN,
      cy: CHUNK_COORD_MIN,
      lx: 0,
      ly: 0,
      bitIndex: 0,
    });
    assert.deepEqual(pixelToChunk(INT32_MAX, INT32_MAX), {
      cx: CHUNK_COORD_MAX,
      cy: CHUNK_COORD_MAX,
      lx: 127,
      ly: 127,
      bitIndex: 16_383,
    });
  });

  it('formats canonical chunk IDs', () => {
    assert.equal(chunkId(-2, 5), '-2:5');
    assert.equal(chunkId(0, 0), '0:0');
  });
});

describe('4-bit chunk bitfield helpers', () => {
  it('packs and unpacks adjacent high/low nibbles matching Redis BITFIELD u4', () => {
    const buf = new Uint8Array(CHUNK_BYTE_LENGTH);

    setPixelColor(buf, 0, 0, 5);
    setPixelColor(buf, 1, 0, 14);
    assert.equal(buf[0], 0x5e);
    assert.equal(getPixelColor(buf, 0, 0), 5);
    assert.equal(getPixelColor(buf, 1, 0), 14);

    // Updating one nibble preserves its sibling
    setPixelColor(buf, 0, 0, 15);
    assert.equal(buf[0], 0xfe);
    assert.equal(getPixelColor(buf, 0, 0), 15);
    assert.equal(getPixelColor(buf, 1, 0), 14);

    // Last pixel in chunk occupies low nibble of byte 8191
    setPixelColor(buf, 127, 127, 9);
    assert.equal(buf[CHUNK_BYTE_LENGTH - 1], 0x09);
    assert.equal(getPixelColor(buf, 127, 127), 9);
  });

  it('treats bytes past the end of a partial buffer as color 0', () => {
    const partial = new Uint8Array([0xa3]);
    assert.equal(getPixelColor(partial, 0, 0), 10);
    assert.equal(getPixelColor(partial, 1, 0), 3);
    assert.equal(getPixelColor(partial, 2, 0), 0);
    assert.equal(getPixelColor(partial, 127, 127), 0);
  });

  it('decodes partial base64 chunks into full 8192-byte buffers', () => {
    const decoded = decodeBase64Chunk(Buffer.from([0x5e]).toString('base64'));
    assert.equal(decoded.length, CHUNK_BYTE_LENGTH);
    assert.equal(getPixelColor(decoded, 0, 0), 5);
    assert.equal(getPixelColor(decoded, 1, 0), 14);
    assert.equal(getPixelColor(decoded, 2, 0), 0);
  });
});

describe('coordinate, color, viewport, and wire schemas', () => {
  it('enforces int32 and palette color bounds', () => {
    assert.equal(int32Schema.safeParse(INT32_MIN).success, true);
    assert.equal(int32Schema.safeParse(INT32_MAX).success, true);
    assert.equal(int32Schema.safeParse(INT32_MIN - 1).success, false);
    assert.equal(int32Schema.safeParse(INT32_MAX + 1).success, false);
    assert.equal(int32Schema.safeParse(1.5).success, false);

    assert.equal(colorSchema.safeParse(0).success, true);
    assert.equal(colorSchema.safeParse(15).success, true);
    assert.equal(colorSchema.safeParse(-1).success, false);
    assert.equal(colorSchema.safeParse(16).success, false);
  });

  it('enforces viewport ordering, chunk bounds, and 36-chunk cap', () => {
    assert.equal(
      viewportBoundsSchema.safeParse({ minCx: -3, maxCx: 2, minCy: -3, maxCy: 2 }).success,
      true,
    );
    assert.equal(
      viewportBoundsSchema.safeParse({ minCx: 0, maxCx: 5, minCy: 0, maxCy: 6 }).success,
      false,
    );
    assert.equal(
      viewportBoundsSchema.safeParse({ minCx: 2, maxCx: 1, minCy: 0, maxCy: 0 }).success,
      false,
    );
    assert.equal(
      viewportBoundsSchema.safeParse({ minCx: 0, maxCx: 0, minCy: 2, maxCy: 1 }).success,
      false,
    );
    assert.equal(
      viewportBoundsSchema.safeParse({
        minCx: CHUNK_COORD_MIN,
        maxCx: CHUNK_COORD_MAX,
        minCy: 0,
        maxCy: 0,
      }).success,
      false,
    );
  });

  it('validates HTTP response and SSE wire payloads', () => {
    assert.equal(
      chunksResponseSchema.safeParse({ chunks: [{ cx: 0, cy: -1, ver: 3, data: 'AA==' }] }).success,
      true,
    );
    assert.equal(pixelWriteResponseSchema.safeParse({ ver: 2, cooldownMs: 5000 }).success, true);
    assert.equal(
      apiErrorResponseSchema.safeParse({ error: 'Cooldown active', retryAfterMs: 1200 }).success,
      true,
    );
    assert.equal(sseInitEventSchema.safeParse({ clientId: 'abc', cooldownMs: 5000 }).success, true);

    const event = { x: -5, y: 12, color: 7, cx: -1, cy: 0, ver: 4 };
    assert.deepEqual(parseSsePixelMessage('-5,12,7,-1,0,4'), event);
    assert.equal(parseSsePixelMessage('-5,12,16,-1,0,4'), null);
    assert.equal(parseSsePixelMessage('bad'), null);

    assert.deepEqual(parseSsePixelBatch('-5,12,7,-1,0,4'), [event]);
    assert.deepEqual(parseSsePixelBatch('-5,12,7,-1,0,4\n0,0,1,0,0,1\nbad\n'), [
      event,
      { x: 0, y: 0, color: 1, cx: 0, cy: 0, ver: 1 },
    ]);
    assert.deepEqual(parseSsePixelBatch('bad'), []);
  });
});
