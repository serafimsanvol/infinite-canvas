import { CHUNK_BYTE_LENGTH, CHUNK_SIZE } from './constants.ts';

export function chunkId(cx: number, cy: number): string {
  return `${cx}:${cy}`;
}

export interface PixelChunkAddress {
  cx: number;
  cy: number;
  lx: number;
  ly: number;
  bitIndex: number;
}

export function pixelToChunk(x: number, y: number): PixelChunkAddress {
  const cx = Math.floor(x / CHUNK_SIZE) || 0;
  const cy = Math.floor(y / CHUNK_SIZE) || 0;
  const lx = x - cx * CHUNK_SIZE;
  const ly = y - cy * CHUNK_SIZE;
  return { cx, cy, lx, ly, bitIndex: ly * CHUNK_SIZE + lx };
}

export function getPixelColor(buf: Uint8Array, lx: number, ly: number): number {
  const bitIndex = ly * CHUNK_SIZE + lx;
  const byte = buf[bitIndex >> 1];
  if (byte === undefined) {
    return 0;
  }
  return (bitIndex & 1) === 0 ? (byte >> 4) & 0x0f : byte & 0x0f;
}

export function setPixelColor(buf: Uint8Array, lx: number, ly: number, color: number): void {
  const bitIndex = ly * CHUNK_SIZE + lx;
  const byteIndex = bitIndex >> 1;
  const current = buf[byteIndex] ?? 0;
  const masked = color & 0x0f;
  buf[byteIndex] =
    (bitIndex & 1) === 0 ? (current & 0x0f) | (masked << 4) : (current & 0xf0) | masked;
}

export function decodeBase64Chunk(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(CHUNK_BYTE_LENGTH);
  const length = Math.min(binary.length, CHUNK_BYTE_LENGTH);
  for (let i = 0; i < length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
