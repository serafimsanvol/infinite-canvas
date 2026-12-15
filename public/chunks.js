import { CHUNK_BYTE_LENGTH, CHUNK_SIZE } from './constants.js';

export function chunkKey(cx, cy) {
  return `${cx}:${cy}`;
}

export function pixelToChunk(x, y) {
  const cx = Math.floor(x / CHUNK_SIZE) || 0;
  const cy = Math.floor(y / CHUNK_SIZE) || 0;
  return {
    cx,
    cy,
    lx: x - cx * CHUNK_SIZE,
    ly: y - cy * CHUNK_SIZE,
  };
}

export function getPixelColor(buf, lx, ly) {
  const bitIndex = ly * CHUNK_SIZE + lx;
  const byte = buf[bitIndex >> 1];
  if (byte === undefined) {
    return 0;
  }
  return (bitIndex & 1) === 0 ? (byte >> 4) & 0x0f : byte & 0x0f;
}

export function setPixelColor(buf, lx, ly, color) {
  const bitIndex = ly * CHUNK_SIZE + lx;
  const byteIndex = bitIndex >> 1;
  const current = buf[byteIndex] ?? 0;
  const masked = color & 0x0f;
  buf[byteIndex] =
    (bitIndex & 1) === 0 ? (current & 0x0f) | (masked << 4) : (current & 0xf0) | masked;
}

export function decodeBase64Chunk(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(CHUNK_BYTE_LENGTH);
  const length = Math.min(binary.length, CHUNK_BYTE_LENGTH);
  for (let i = 0; i < length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function getOrCreateChunk(chunks, cx, cy) {
  const key = chunkKey(cx, cy);
  let buf = chunks.get(key);
  if (!buf) {
    buf = new Uint8Array(CHUNK_BYTE_LENGTH);
    chunks.set(key, buf);
  }
  return buf;
}
