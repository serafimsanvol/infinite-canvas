import {
  CHUNK_BYTE_LENGTH,
  CHUNK_SIZE,
  MAX_CHUNKS_PER_REQUEST,
  MAX_JSON_BODY_BYTES,
  PALETTE,
  chunkId,
  getPixelColor,
  pixelToChunk,
  setPixelColor,
  type KnownChunkVersions,
  type ViewportBounds,
} from '@infinite-canvas/shared';

export const MAX_CACHED_CHUNKS = 1_024;

// Endian-safe packed RGBA colors matching ImageData's Uint8ClampedArray layout.
const PALETTE_RGBA = new Uint32Array(PALETTE.length);
{
  const bytes = new Uint8Array(PALETTE_RGBA.buffer);
  for (let i = 0; i < PALETTE.length; i++) {
    const hex = PALETTE[i] ?? '#ffffff';
    bytes[i * 4] = Number.parseInt(hex.slice(1, 3), 16);
    bytes[i * 4 + 1] = Number.parseInt(hex.slice(3, 5), 16);
    bytes[i * 4 + 2] = Number.parseInt(hex.slice(5, 7), 16);
    bytes[i * 4 + 3] = 255;
  }
}
const DEFAULT_RGBA = PALETTE_RGBA[0] ?? 0xffffffff;

export interface ChunkSurface {
  drawTo(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void;
  paintAll(bytes: Uint8Array): void;
  paintPixel(lx: number, ly: number, color: number): void;
  release(): void;
}

export interface ChunkEntry {
  readonly cx: number;
  readonly cy: number;
  ver: number;
  bytes: Uint8Array;
  readonly surface: ChunkSurface;
}

function createOffscreenSurface(): ChunkSurface {
  const canvas = new OffscreenCanvas(CHUNK_SIZE, CHUNK_SIZE);
  const rawCtx = canvas.getContext('2d');
  if (!rawCtx) {
    throw new Error('Unable to acquire 2D OffscreenCanvas context');
  }
  const ctx: OffscreenCanvasRenderingContext2D = rawCtx;
  ctx.fillStyle = PALETTE[0];
  ctx.fillRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);

  return {
    drawTo(targetCtx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
      targetCtx.drawImage(canvas, x, y, w, h);
    },
    paintAll(bytes: Uint8Array): void {
      const imageData = ctx.createImageData(CHUNK_SIZE, CHUNK_SIZE);
      const pixels = new Uint32Array(imageData.data.buffer);
      const totalBytes = Math.min(bytes.length, CHUNK_BYTE_LENGTH);

      for (let i = 0; i < totalBytes; i++) {
        const byte = bytes[i] ?? 0;
        pixels[i * 2] = PALETTE_RGBA[(byte >> 4) & 0x0f] ?? DEFAULT_RGBA;
        pixels[i * 2 + 1] = PALETTE_RGBA[byte & 0x0f] ?? DEFAULT_RGBA;
      }

      ctx.putImageData(imageData, 0, 0);
    },
    paintPixel(lx: number, ly: number, color: number): void {
      ctx.fillStyle = PALETTE[color] ?? PALETTE[0];
      ctx.fillRect(lx, ly, 1, 1);
    },
    release(): void {
      canvas.width = 0;
      canvas.height = 0;
    },
  };
}

function isInBounds(cx: number, cy: number, bounds: ViewportBounds): boolean {
  return cx >= bounds.minCx && cx <= bounds.maxCx && cy >= bounds.minCy && cy <= bounds.maxCy;
}

export function createChunkCache(
  maxChunks = MAX_CACHED_CHUNKS,
  createSurface: () => ChunkSurface = createOffscreenSurface,
) {
  const entries = new Map<string, ChunkEntry>();

  function touch(key: string, entry: ChunkEntry): ChunkEntry {
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  }

  function evict(activeBounds: ViewportBounds): void {
    for (const [key, entry] of entries) {
      if (entries.size <= maxChunks) {
        return;
      }
      if (isInBounds(entry.cx, entry.cy, activeBounds)) {
        continue;
      }
      entry.surface.release();
      entries.delete(key);
    }
  }

  function getOrAllocate(cx: number, cy: number, activeBounds: ViewportBounds): ChunkEntry {
    const key = chunkId(cx, cy);
    const existing = entries.get(key);
    if (existing) {
      return touch(key, existing);
    }

    const created: ChunkEntry = {
      cx,
      cy,
      ver: 0,
      bytes: new Uint8Array(CHUNK_BYTE_LENGTH),
      surface: createSurface(),
    };
    entries.set(key, created);
    evict(activeBounds);
    return created;
  }

  return {
    get size(): number {
      return entries.size;
    },
    get(cx: number, cy: number): ChunkEntry | undefined {
      const key = chunkId(cx, cy);
      const entry = entries.get(key);
      return entry ? touch(key, entry) : undefined;
    },
    getVersion(cx: number, cy: number): number {
      return entries.get(chunkId(cx, cy))?.ver ?? 0;
    },
    getPixelColor(x: number, y: number): number {
      const { cx, cy, lx, ly } = pixelToChunk(x, y);
      const entry = entries.get(chunkId(cx, cy));
      return entry ? getPixelColor(entry.bytes, lx, ly) : 0;
    },
    setChunk(
      cx: number,
      cy: number,
      ver: number,
      bytes: Uint8Array,
      activeBounds: ViewportBounds,
    ): ChunkEntry {
      const entry = getOrAllocate(cx, cy, activeBounds);
      entry.ver = ver;
      entry.bytes = bytes;
      entry.surface.paintAll(bytes);
      return entry;
    },
    setPixel(
      x: number,
      y: number,
      color: number,
      activeBounds: ViewportBounds,
      nextVer?: number,
    ): ChunkEntry {
      const { cx, cy, lx, ly } = pixelToChunk(x, y);
      const entry = getOrAllocate(cx, cy, activeBounds);
      setPixelColor(entry.bytes, lx, ly, color);
      entry.surface.paintPixel(lx, ly, color);
      if (nextVer !== undefined && nextVer > entry.ver) {
        entry.ver = nextVer;
      }
      return entry;
    },
    getKnownVersions(bounds: ViewportBounds): KnownChunkVersions {
      const known: KnownChunkVersions = {};
      let totalBytes = JSON.stringify({ ...bounds, known: {} }).length;
      let count = 0;

      for (let cy = bounds.minCy; cy <= bounds.maxCy; cy++) {
        for (let cx = bounds.minCx; cx <= bounds.maxCx; cx++) {
          if (count >= MAX_CHUNKS_PER_REQUEST) {
            return known;
          }
          const key = chunkId(cx, cy);
          const entry = entries.get(key);
          if (!entry || entry.ver < 1) {
            continue;
          }
          const entryBytes = (count > 0 ? 1 : 0) + key.length + 3 + String(entry.ver).length;
          if (totalBytes + entryBytes > MAX_JSON_BODY_BYTES) {
            return known;
          }
          known[key] = entry.ver;
          totalBytes += entryBytes;
          count++;
        }
      }

      return known;
    },
    clear(): void {
      for (const entry of entries.values()) {
        entry.surface.release();
      }
      entries.clear();
    },
  };
}

export type ChunkCache = ReturnType<typeof createChunkCache>;
