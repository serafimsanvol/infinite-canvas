import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CHUNK_BYTE_LENGTH,
  CHUNK_COORD_MIN,
  CHUNK_SIZE,
  MAX_JSON_BODY_BYTES,
  setPixelColor,
  type ViewportBounds,
} from '@infinite-canvas/shared';
import { buildChunksQueryBody } from '../src/api.ts';
import { createChunkCache, type ChunkSurface } from '../src/cache.ts';

interface StubSurfaceState {
  canvas: { width: number; height: number };
  paintAllCalls: number;
  paintPixelCalls: Array<{ lx: number; ly: number; color: number }>;
  released: boolean;
}

function createStubSurfaceFactory(): {
  factory: () => ChunkSurface;
  surfaces: StubSurfaceState[];
} {
  const surfaces: StubSurfaceState[] = [];

  function factory(): ChunkSurface {
    const state: StubSurfaceState = {
      canvas: { width: CHUNK_SIZE, height: CHUNK_SIZE },
      paintAllCalls: 0,
      paintPixelCalls: [],
      released: false,
    };
    surfaces.push(state);

    return {
      drawTo() {},
      paintAll() {
        state.paintAllCalls++;
      },
      paintPixel(lx, ly, color) {
        state.paintPixelCalls.push({ lx, ly, color });
      },
      release() {
        state.canvas.width = 0;
        state.canvas.height = 0;
        state.released = true;
      },
    };
  }

  return { factory, surfaces };
}

describe('createChunkCache', () => {
  it('stores chunks, updates single pixels, and reads negative coordinates', () => {
    const { factory, surfaces } = createStubSurfaceFactory();
    const cache = createChunkCache(10, factory);
    const bounds: ViewportBounds = { minCx: -1, maxCx: 0, minCy: -1, maxCy: 0 };

    const bytes = new Uint8Array(CHUNK_BYTE_LENGTH);
    setPixelColor(bytes, 127, 127, 5);
    cache.setChunk(-1, -1, 3, bytes, bounds);

    assert.equal(cache.size, 1);
    assert.equal(cache.getVersion(-1, -1), 3);
    assert.equal(cache.getPixelColor(-1, -1), 5);
    assert.equal(surfaces[0]?.paintAllCalls, 1);

    cache.setPixel(-1, -1, 11, bounds, 4);
    assert.equal(cache.getVersion(-1, -1), 4);
    assert.equal(cache.getPixelColor(-1, -1), 11);
    assert.deepEqual(surfaces[0]?.paintPixelCalls, [{ lx: 127, ly: 127, color: 11 }]);
  });

  it('evicts least-recently-used entries outside active viewport and releases GPU backing', () => {
    const { factory, surfaces } = createStubSurfaceFactory();
    const cache = createChunkCache(2, factory);
    const activeBounds: ViewportBounds = { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 };

    cache.setChunk(0, 0, 1, new Uint8Array(CHUNK_BYTE_LENGTH), activeBounds);
    cache.setChunk(1, 0, 1, new Uint8Array(CHUNK_BYTE_LENGTH), activeBounds);

    // Touch (0, 0) and keep (0, 0) inside active viewport; inserting (2, 0) evicts (1, 0).
    cache.setChunk(2, 0, 1, new Uint8Array(CHUNK_BYTE_LENGTH), activeBounds);

    assert.equal(cache.size, 2);
    assert.ok(cache.get(0, 0));
    assert.equal(cache.get(1, 0), undefined);
    assert.ok(cache.get(2, 0));

    assert.equal(surfaces[1]?.released, true);
    assert.equal(surfaces[1]?.canvas.width, 0);
    assert.equal(surfaces[1]?.canvas.height, 0);
  });

  it('skips active viewport chunks even when they are oldest', () => {
    const { factory, surfaces } = createStubSurfaceFactory();
    const cache = createChunkCache(2, factory);
    const activeBounds: ViewportBounds = { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 };

    cache.setChunk(0, 0, 1, new Uint8Array(CHUNK_BYTE_LENGTH), activeBounds);
    cache.setChunk(5, 5, 1, new Uint8Array(CHUNK_BYTE_LENGTH), activeBounds);
    // (0, 0) is oldest, but inside activeBounds; (5, 5) must be evicted instead.
    cache.setChunk(6, 6, 1, new Uint8Array(CHUNK_BYTE_LENGTH), activeBounds);

    assert.equal(cache.size, 2);
    assert.ok(cache.get(0, 0));
    assert.equal(cache.get(5, 5), undefined);
    assert.ok(cache.get(6, 6));
    assert.equal(surfaces[0]?.released, false);
    assert.equal(surfaces[1]?.released, true);
  });

  it('scopes known versions to active bounds, skips ver=0, and caps JSON body <= 1024 bytes', () => {
    const { factory } = createStubSurfaceFactory();
    const cache = createChunkCache(64, factory);
    const bounds: ViewportBounds = {
      minCx: CHUNK_COORD_MIN,
      maxCx: CHUNK_COORD_MIN + 5,
      minCy: CHUNK_COORD_MIN,
      maxCy: CHUNK_COORD_MIN + 5,
    };

    // Out-of-viewport chunk should not be included.
    cache.setChunk(0, 0, 99, new Uint8Array(CHUNK_BYTE_LENGTH), bounds);
    // Optimistic-only chunk with ver=0 inside viewport should not be included.
    cache.setPixel(CHUNK_COORD_MIN * CHUNK_SIZE, CHUNK_COORD_MIN * CHUNK_SIZE, 3, bounds);

    for (let cy = bounds.minCy; cy <= bounds.maxCy; cy++) {
      for (let cx = bounds.minCx; cx <= bounds.maxCx; cx++) {
        if (cx === bounds.minCx && cy === bounds.minCy) {
          continue;
        }
        cache.setChunk(cx, cy, 123_456_789, new Uint8Array(CHUNK_BYTE_LENGTH), bounds);
      }
    }

    const known = cache.getKnownVersions(bounds);
    assert.equal(known['0:0'], undefined);
    assert.equal(known[`${bounds.minCx}:${bounds.minCy}`], undefined);
    assert.equal(Object.keys(known).length, 35);

    const body = buildChunksQueryBody(bounds, known);
    assert.ok(body.length <= MAX_JSON_BODY_BYTES);
    const parsed: unknown = JSON.parse(body);
    assert.ok(typeof parsed === 'object' && parsed !== null && 'known' in parsed);
    assert.ok(typeof parsed.known === 'object' && parsed.known !== null);
    assert.ok(Object.keys(parsed.known).length > 0);
  });
});
