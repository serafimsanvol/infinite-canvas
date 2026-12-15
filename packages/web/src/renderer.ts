import {
  CHUNK_SIZE,
  PALETTE,
  chunkId,
  getPixelColor,
  type ViewportBounds,
} from '@infinite-canvas/shared';
import { INITIAL_ZOOM } from './constants.ts';

export interface WorldPoint {
  x: number;
  y: number;
}

export interface CanvasRenderer {
  readonly visibleBounds: ViewportBounds;
  screenToWorld(clientX: number, clientY: number): WorldPoint;
  render(chunks: ReadonlyMap<string, Uint8Array>, hoveredPixel: WorldPoint | null): void;
}

export function createRenderer(canvas: HTMLCanvasElement): CanvasRenderer {
  const rawCtx = canvas.getContext('2d');
  if (!rawCtx) {
    throw new Error('Unable to acquire 2D canvas context');
  }
  const ctx: CanvasRenderingContext2D = rawCtx;

  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(viewportWidth * dpr);
  canvas.height = Math.round(viewportHeight * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.imageSmoothingEnabled = false;

  const originX = Math.floor(viewportWidth / 2);
  const originY = Math.floor(viewportHeight / 2);

  const visibleWorldMinX = Math.floor(-originX / INITIAL_ZOOM);
  const visibleWorldMaxX = Math.floor((viewportWidth - 1 - originX) / INITIAL_ZOOM);
  const visibleWorldMinY = Math.floor(-originY / INITIAL_ZOOM);
  const visibleWorldMaxY = Math.floor((viewportHeight - 1 - originY) / INITIAL_ZOOM);

  const visibleBounds: ViewportBounds = {
    minCx: Math.floor(visibleWorldMinX / CHUNK_SIZE) || 0,
    maxCx: Math.floor(visibleWorldMaxX / CHUNK_SIZE) || 0,
    minCy: Math.floor(visibleWorldMinY / CHUNK_SIZE) || 0,
    maxCy: Math.floor(visibleWorldMaxY / CHUNK_SIZE) || 0,
  };

  function screenToWorld(clientX: number, clientY: number): WorldPoint {
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.floor((clientX - rect.left - originX) / INITIAL_ZOOM),
      y: Math.floor((clientY - rect.top - originY) / INITIAL_ZOOM),
    };
  }

  function render(chunks: ReadonlyMap<string, Uint8Array>, hoveredPixel: WorldPoint | null): void {
    ctx.fillStyle = PALETTE[0];
    ctx.fillRect(0, 0, viewportWidth, viewportHeight);

    // Draw subtle (0, 0) origin axis lines along chunk boundaries.
    ctx.fillStyle = 'rgba(0, 0, 0, 0.14)';
    ctx.fillRect(originX, 0, 1, viewportHeight);
    ctx.fillRect(0, originY, viewportWidth, 1);

    let activeFill = '';

    for (let cy = visibleBounds.minCy; cy <= visibleBounds.maxCy; cy++) {
      const chunkBaseY = cy * CHUNK_SIZE;
      const startLy = Math.max(0, visibleWorldMinY - chunkBaseY);
      const endLy = Math.min(CHUNK_SIZE - 1, visibleWorldMaxY - chunkBaseY);

      for (let cx = visibleBounds.minCx; cx <= visibleBounds.maxCx; cx++) {
        const buf = chunks.get(chunkId(cx, cy));
        if (!buf) {
          continue;
        }

        const chunkBaseX = cx * CHUNK_SIZE;
        const startLx = Math.max(0, visibleWorldMinX - chunkBaseX);
        const endLx = Math.min(CHUNK_SIZE - 1, visibleWorldMaxX - chunkBaseX);

        for (let ly = startLy; ly <= endLy; ly++) {
          const sy = originY + (chunkBaseY + ly) * INITIAL_ZOOM;
          for (let lx = startLx; lx <= endLx; lx++) {
            const color = getPixelColor(buf, lx, ly);
            if (color === 0) {
              continue;
            }
            const hex = PALETTE[color];
            if (!hex) {
              continue;
            }
            if (hex !== activeFill) {
              ctx.fillStyle = hex;
              activeFill = hex;
            }
            const sx = originX + (chunkBaseX + lx) * INITIAL_ZOOM;
            ctx.fillRect(sx, sy, INITIAL_ZOOM, INITIAL_ZOOM);
          }
        }
      }
    }

    if (hoveredPixel) {
      const sx = originX + hoveredPixel.x * INITIAL_ZOOM;
      const sy = originY + hoveredPixel.y * INITIAL_ZOOM;
      ctx.strokeStyle = '#18181b';
      ctx.lineWidth = 1;
      ctx.strokeRect(sx + 0.5, sy + 0.5, INITIAL_ZOOM - 1, INITIAL_ZOOM - 1);
      ctx.strokeStyle = '#ffffff';
      ctx.strokeRect(sx + 1.5, sy + 1.5, INITIAL_ZOOM - 3, INITIAL_ZOOM - 3);
    }
  }

  return { visibleBounds, screenToWorld, render };
}
