import {
  chunkId,
  pixelToChunk,
  type ChunkPayload,
  type KnownChunkVersions,
} from '@infinite-canvas/shared';
import type { Redis, Result } from 'ioredis';
import { PIXELS_PUBSUB_CHANNEL } from '../constants.ts';
import { nowEpochMicros, withRedisSpan } from '../otel.ts';

export function chunkKey(cx: number, cy: number): string {
  return `chunk:{${cx}:${cy}}`;
}

export function chunkVersionKey(cx: number, cy: number): string {
  return `cver:{${cx}:${cy}}`;
}

const WRITE_PIXEL_COMMAND = 'writePixel';

export const WRITE_PIXEL_SCRIPT = `
redis.call('BITFIELD', KEYS[1], 'SET', 'u4', '#' .. ARGV[1], ARGV[2])
local ver = redis.call('INCR', KEYS[2])
local msg = ARGV[4] .. ',' .. ARGV[5] .. ',' .. ARGV[2] .. ',' .. ARGV[6] .. ',' .. ARGV[7] .. ',' .. ver .. ',' .. ARGV[8]
redis.call('PUBLISH', ARGV[3], msg)
return ver
`.trim();

declare module 'ioredis' {
  interface RedisCommander<Context> {
    [WRITE_PIXEL_COMMAND](
      chunkKey: string,
      versionKey: string,
      bitIndex: number,
      color: number,
      channel: string,
      x: number,
      y: number,
      cx: number,
      cy: number,
      placedAtUs: number,
    ): Result<number | string, Context>;
  }
}

export interface WritePixelResult {
  cx: number;
  cy: number;
  ver: number;
}

export function registerWritePixelCommand(redis: Redis): void {
  redis.defineCommand(WRITE_PIXEL_COMMAND, {
    numberOfKeys: 2,
    lua: WRITE_PIXEL_SCRIPT,
  });
}

export async function writePixel(
  redis: Redis,
  x: number,
  y: number,
  color: number,
): Promise<WritePixelResult> {
  const { cx, cy, bitIndex } = pixelToChunk(x, y);
  const id = chunkId(cx, cy);
  const placedAtUs = nowEpochMicros();

  return withRedisSpan(
    'pixel.write',
    'redis.pixel.write',
    { 'canvas.chunk_id': id, 'canvas.color': color },
    async (span) => {
      const rawVer = await redis[WRITE_PIXEL_COMMAND](
        chunkKey(cx, cy),
        chunkVersionKey(cx, cy),
        bitIndex,
        color,
        PIXELS_PUBSUB_CHANNEL,
        x,
        y,
        cx,
        cy,
        placedAtUs,
      );
      const ver = Number(rawVer);
      span.setAttribute('canvas.chunk_version', ver);
      span.addEvent('redis.publish', { 'messaging.destination.name': PIXELS_PUBSUB_CHANNEL });
      return { cx, cy, ver };
    },
  );
}

export async function readChunks(
  redis: Redis,
  minCx: number,
  maxCx: number,
  minCy: number,
  maxCy: number,
  known?: Readonly<KnownChunkVersions>,
): Promise<ChunkPayload[]> {
  const coords: Array<{ cx: number; cy: number }> = [];
  const verKeys: string[] = [];

  for (let cy = minCy; cy <= maxCy; cy++) {
    for (let cx = minCx; cx <= maxCx; cx++) {
      coords.push({ cx, cy });
      verKeys.push(chunkVersionKey(cx, cy));
    }
  }

  if (coords.length === 0) {
    return [];
  }

  const verValues = await withRedisSpan(
    'chunks.mget_versions',
    'redis.chunks.mget_versions',
    { 'canvas.chunks_requested': coords.length },
    () => redis.mget(...verKeys),
  );
  const existing: Array<{ cx: number; cy: number; ver: number }> = [];
  const existingChunkKeys: string[] = [];

  for (let i = 0; i < coords.length; i++) {
    const coord = coords[i];
    const rawVer = verValues[i];
    if (!coord || rawVer === null || rawVer === undefined) {
      continue;
    }

    const ver = Number(rawVer);
    if (!Number.isInteger(ver) || ver <= 0) {
      continue;
    }

    if (known) {
      const id = chunkId(coord.cx, coord.cy);
      const knownVer = Object.hasOwn(known, id) ? known[id] : undefined;
      if (knownVer !== undefined && ver <= knownVer) {
        continue;
      }
    }

    existing.push({ cx: coord.cx, cy: coord.cy, ver });
    existingChunkKeys.push(chunkKey(coord.cx, coord.cy));
  }

  if (existing.length === 0) {
    return [];
  }

  const buffers = await withRedisSpan(
    'chunks.mget_data',
    'redis.chunks.mget_data',
    { 'canvas.chunks_to_fetch': existing.length },
    () => redis.mgetBuffer(...existingChunkKeys),
  );
  const chunks: ChunkPayload[] = [];

  for (let i = 0; i < existing.length; i++) {
    const entry = existing[i];
    const buf = buffers[i];
    if (!entry || !buf) {
      continue;
    }

    chunks.push({
      cx: entry.cx,
      cy: entry.cy,
      ver: entry.ver,
      data: buf.toString('base64'),
    });
  }

  return chunks;
}
