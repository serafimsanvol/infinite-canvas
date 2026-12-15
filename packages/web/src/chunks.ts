import { CHUNK_BYTE_LENGTH, chunkId } from '@infinite-canvas/shared';

export function getOrCreateChunk(
  chunks: Map<string, Uint8Array>,
  cx: number,
  cy: number,
): Uint8Array {
  const key = chunkId(cx, cy);
  let buf = chunks.get(key);
  if (!buf) {
    buf = new Uint8Array(CHUNK_BYTE_LENGTH);
    chunks.set(key, buf);
  }
  return buf;
}
