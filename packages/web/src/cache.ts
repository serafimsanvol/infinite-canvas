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

interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

function parsePaletteRgb(): readonly RgbColor[] {
  return PALETTE.map((hex) => ({
    r: Number.parseInt(hex.slice(1, 3), 16),
    g: Number.parseInt(hex.slice(3, 5), 16),
    b: Number.parseInt(hex.slice(5, 7), 16),
  }));
}

const PALETTE_RGB = parsePaletteRgb();
const DEFAULT_RGB: RgbColor = PALETTE_RGB[0] ?? { r: 255, g: 255, b: 255 };

export interface ChunkBitmap {
  width: number;
  height: number;
}

export interface ChunkSurface<TCanvas extends ChunkBitmap = OffscreenCanvas> {
  readonly canvas: TCanvas;
  paintAll(bytes: Uint8Array): void;
  paintPixel(lx: number, ly: number, color: number): void;
  release(): void;
}

export interface ChunkEntry<TCanvas extends ChunkBitmap = OffscreenCanvas> {
  readonly cx: number;
  readonly cy: number;
  ver: number;
  bytes: Uint8Array;
  readonly canvas: TCanvas;
}

interface InternalChunkEntry<TCanvas extends ChunkBitmap> extends ChunkEntry<TCanvas> {
  readonly surface: ChunkSurface<TCanvas>;
}

export function createOffscreenChunkSurface(): ChunkSurface {
  const canvas = new OffscreenCanvas(CHUNK_SIZE, CHUNK_SIZE);
  const rawCtx = canvas.getContext('2d');
  if (!rawCtx) {
    throw new Error('Unable to acquire 2D OffscreenCanvas context');
  }
  const ctx: OffscreenCanvasRenderingContext2D = rawCtx;
  ctx.fillStyle = PALETTE[0];
  ctx.fillRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);

  function paintAll(bytes: Uint8Array): void {
    const imageData = ctx.createImageData(CHUNK_SIZE, CHUNK_SIZE);
    const pixels = imageData.data;
    const totalBytes = Math.min(bytes.length, CHUNK_BYTE_LENGTH);

    for (let byteIndex = 0; byteIndex < totalBytes; byteIndex++) {
      const byte = bytes[byteIndex] ?? 0;
      const hiColor = PALETTE_RGB[(byte >> 4) & 0x0f] ?? DEFAULT_RGB;
      const loColor = PALETTE_RGB[byte & 0x0f] ?? DEFAULT_RGB;
      const offset = byteIndex * 8;

      pixels[offset] = hiColor.r;
      pixels[offset + 1] = hiColor.g;
      pixels[offset + 2] = hiColor.b;
      pixels[offset + 3] = 255;

      pixels[offset + 4] = loColor.r;
      pixels[offset + 5] = loColor.g;
      pixels[offset + 6] = loColor.b;
      pixels[offset + 7] = 255;
    }

    ctx.putImageData(imageData, 0, 0);
  }

  function paintPixel(lx: number, ly: number, color: number): void {
    ctx.fillStyle = PALETTE[color] ?? PALETTE[0];
    ctx.fillRect(lx, ly, 1, 1);
  }

  function release(): void {
    canvas.width = 0;
    canvas.height = 0;
  }

  return { canvas, paintAll, paintPixel, release };
}

export function isChunkInBounds(cx: number, cy: number, bounds: ViewportBounds): boolean {
  return cx >= bounds.minCx && cx <= bounds.maxCx && cy >= bounds.minCy && cy <= bounds.maxCy;
}

export interface ChunkCache<TCanvas extends ChunkBitmap = OffscreenCanvas> {
  readonly size: number;
  get(cx: number, cy: number): ChunkEntry<TCanvas> | undefined;
  getVersion(cx: number, cy: number): number;
  getPixelColor(x: number, y: number): number;
  setChunk(
    cx: number,
    cy: number,
    ver: number,
    bytes: Uint8Array,
    activeBounds: ViewportBounds,
  ): ChunkEntry<TCanvas>;
  setPixel(
    x: number,
    y: number,
    color: number,
    activeBounds: ViewportBounds,
    nextVer?: number,
  ): ChunkEntry<TCanvas>;
  getKnownVersions(bounds: ViewportBounds): KnownChunkVersions;
  clear(): void;
}

export function createChunkCache<TCanvas extends ChunkBitmap>(
  createSurface: () => ChunkSurface<TCanvas>,
  maxChunks = MAX_CACHED_CHUNKS,
): ChunkCache<TCanvas> {
  const entries = new Map<string, InternalChunkEntry<TCanvas>>();

  function touch(key: string, entry: InternalChunkEntry<TCanvas>): void {
    entries.delete(key);
    entries.set(key, entry);
  }

  function evict(activeBounds: ViewportBounds): void {
    while (entries.size > maxChunks) {
      let evicted = false;
      for (const [key, entry] of entries) {
        if (isChunkInBounds(entry.cx, entry.cy, activeBounds)) {
          continue;
        }
        entry.surface.release();
        entries.delete(key);
        evicted = true;
        break;
      }
      if (!evicted) {
        break;
      }
    }
  }

  function getOrAllocate(
    cx: number,
    cy: number,
    activeBounds: ViewportBounds,
  ): InternalChunkEntry<TCanvas> {
    const key = chunkId(cx, cy);
    const existing = entries.get(key);
    if (existing) {
      touch(key, existing);
      return existing;
    }

    const surface = createSurface();
    const created: InternalChunkEntry<TCanvas> = {
      cx,
      cy,
      ver: 0,
      bytes: new Uint8Array(CHUNK_BYTE_LENGTH),
      canvas: surface.canvas,
      surface,
    };
    entries.set(key, created);
    evict(activeBounds);
    return created;
  }

  function get(cx: number, cy: number): ChunkEntry<TCanvas> | undefined {
    const key = chunkId(cx, cy);
    const entry = entries.get(key);
    if (!entry) {
      return undefined;
    }
    touch(key, entry);
    return entry;
  }

  function getVersion(cx: number, cy: number): number {
    return entries.get(chunkId(cx, cy))?.ver ?? 0;
  }

  function readPixelColor(x: number, y: number): number {
    const { cx, cy, lx, ly } = pixelToChunk(x, y);
    const entry = entries.get(chunkId(cx, cy));
    if (!entry) {
      return 0;
    }
    return getPixelColor(entry.bytes, lx, ly);
  }

  function setChunk(
    cx: number,
    cy: number,
    ver: number,
    bytes: Uint8Array,
    activeBounds: ViewportBounds,
  ): ChunkEntry<TCanvas> {
    const entry = getOrAllocate(cx, cy, activeBounds);
    entry.ver = ver;
    entry.bytes = bytes;
    entry.surface.paintAll(bytes);
    return entry;
  }

  function setPixel(
    x: number,
    y: number,
    color: number,
    activeBounds: ViewportBounds,
    nextVer?: number,
  ): ChunkEntry<TCanvas> {
    const { cx, cy, lx, ly } = pixelToChunk(x, y);
    const entry = getOrAllocate(cx, cy, activeBounds);
    setPixelColor(entry.bytes, lx, ly, color);
    entry.surface.paintPixel(lx, ly, color);
    if (nextVer !== undefined && nextVer > entry.ver) {
      entry.ver = nextVer;
    }
    return entry;
  }

  function getKnownVersions(bounds: ViewportBounds): KnownChunkVersions {
    const known: KnownChunkVersions = {};
    const baseBodyBytes = JSON.stringify({ ...bounds, known: {} }).length;
    let totalBytes = baseBodyBytes;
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
  }

  function clear(): void {
    for (const entry of entries.values()) {
      entry.surface.release();
    }
    entries.clear();
  }

  return {
    get size() {
      return entries.size;
    },
    get,
    getVersion,
    getPixelColor: readPixelColor,
    setChunk,
    setPixel,
    getKnownVersions,
    clear,
  };
}

export function createOffscreenChunkCache(maxChunks = MAX_CACHED_CHUNKS): ChunkCache {
  return createChunkCache(createOffscreenChunkSurface, maxChunks);
}
