import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CHUNK_BYTE_LENGTH, getPixelColor, setPixelColor } from '@infinite-canvas/shared';
import { getOrCreateChunk } from '../src/chunks.ts';

describe('getOrCreateChunk', () => {
  it('allocates a zeroed 8192-byte chunk buffer on miss and reuses it on hit', () => {
    const chunks = new Map<string, Uint8Array>();

    const created = getOrCreateChunk(chunks, -1, 2);
    assert.equal(created.length, CHUNK_BYTE_LENGTH);
    assert.equal(chunks.size, 1);
    assert.equal(chunks.has('-1:2'), true);

    setPixelColor(created, 4, 5, 11);
    const existing = getOrCreateChunk(chunks, -1, 2);
    assert.equal(existing, created);
    assert.equal(getPixelColor(existing, 4, 5), 11);
  });
});
