import { z } from 'zod';
import {
  CHUNK_COORD_MAX,
  CHUNK_COORD_MIN,
  CHUNK_SIZE,
  INT32_MAX,
  INT32_MIN,
  MAX_CHUNKS_PER_REQUEST,
  PALETTE_SIZE,
} from '../constants.ts';

export const int32Schema = z.number().int().min(INT32_MIN).max(INT32_MAX);
export const chunkCoordSchema = z.number().int().min(CHUNK_COORD_MIN).max(CHUNK_COORD_MAX);
export const colorSchema = z
  .number()
  .int()
  .min(0)
  .max(PALETTE_SIZE - 1);

export const viewportBoundsSchema = z
  .object({
    minCx: chunkCoordSchema,
    maxCx: chunkCoordSchema,
    minCy: chunkCoordSchema,
    maxCy: chunkCoordSchema,
  })
  .superRefine((bounds, ctx) => {
    if (bounds.minCx > bounds.maxCx) {
      ctx.addIssue({
        code: 'custom',
        path: ['minCx'],
        message: 'minCx must be <= maxCx',
      });
      return;
    }
    if (bounds.minCy > bounds.maxCy) {
      ctx.addIssue({
        code: 'custom',
        path: ['minCy'],
        message: 'minCy must be <= maxCy',
      });
      return;
    }

    const width = bounds.maxCx - bounds.minCx + 1;
    const height = bounds.maxCy - bounds.minCy + 1;
    if (
      width > MAX_CHUNKS_PER_REQUEST ||
      height > MAX_CHUNKS_PER_REQUEST ||
      width * height > MAX_CHUNKS_PER_REQUEST
    ) {
      ctx.addIssue({
        code: 'custom',
        message: `Viewport exceeds maximum of ${MAX_CHUNKS_PER_REQUEST} chunks`,
      });
    }
  });

export type ViewportBounds = z.output<typeof viewportBoundsSchema>;

const CHUNK_ID_RE = /^(?:0|-?[1-9]\d*):(?:0|-?[1-9]\d*)$/;

const chunkIdSchema = z.string().refine(
  (value) => {
    if (!CHUNK_ID_RE.test(value)) {
      return false;
    }
    const sep = value.indexOf(':');
    const cx = Number(value.slice(0, sep));
    const cy = Number(value.slice(sep + 1));
    return (
      cx >= CHUNK_COORD_MIN &&
      cx <= CHUNK_COORD_MAX &&
      cy >= CHUNK_COORD_MIN &&
      cy <= CHUNK_COORD_MAX
    );
  },
  { message: 'Invalid chunk coordinate key' },
);

export const knownChunksSchema = z
  .record(chunkIdSchema, z.number().int().min(1))
  .refine((known) => Object.keys(known).length <= MAX_CHUNKS_PER_REQUEST, {
    message: `known exceeds maximum of ${MAX_CHUNKS_PER_REQUEST} entries`,
  });

export type KnownChunkVersions = z.output<typeof knownChunksSchema>;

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

export function chunkKey(cx: number, cy: number): string {
  return `chunk:{${cx}:${cy}}`;
}

export function chunkVersionKey(cx: number, cy: number): string {
  return `cver:{${cx}:${cy}}`;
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
