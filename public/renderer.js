import { chunkKey, getPixelColor } from './chunks.js';
import { CHUNK_SIZE, PALETTE, ZOOM } from './constants.js';

export function createRenderer(canvas) {
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Unable to acquire 2D canvas context');
  }

  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(viewportWidth * dpr);
  canvas.height = Math.round(viewportHeight * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.imageSmoothingEnabled = false;

  const originX = Math.floor(viewportWidth / 2);
  const originY = Math.floor(viewportHeight / 2);

  const visibleWorldMinX = Math.floor(-originX / ZOOM);
  const visibleWorldMaxX = Math.floor((viewportWidth - 1 - originX) / ZOOM);
  const visibleWorldMinY = Math.floor(-originY / ZOOM);
  const visibleWorldMaxY = Math.floor((viewportHeight - 1 - originY) / ZOOM);

  const visibleBounds = {
    minCx: Math.floor(visibleWorldMinX / CHUNK_SIZE) || 0,
    maxCx: Math.floor(visibleWorldMaxX / CHUNK_SIZE) || 0,
    minCy: Math.floor(visibleWorldMinY / CHUNK_SIZE) || 0,
    maxCy: Math.floor(visibleWorldMaxY / CHUNK_SIZE) || 0,
  };

  function screenToWorld(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.floor((clientX - rect.left - originX) / ZOOM),
      y: Math.floor((clientY - rect.top - originY) / ZOOM),
    };
  }

  function render(chunks, hoveredPixel) {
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
        const buf = chunks.get(chunkKey(cx, cy));
        if (!buf) {
          continue;
        }

        const chunkBaseX = cx * CHUNK_SIZE;
        const startLx = Math.max(0, visibleWorldMinX - chunkBaseX);
        const endLx = Math.min(CHUNK_SIZE - 1, visibleWorldMaxX - chunkBaseX);

        for (let ly = startLy; ly <= endLy; ly++) {
          const sy = originY + (chunkBaseY + ly) * ZOOM;
          for (let lx = startLx; lx <= endLx; lx++) {
            const color = getPixelColor(buf, lx, ly);
            if (color === 0) {
              continue;
            }
            const hex = PALETTE[color];
            if (hex !== activeFill) {
              ctx.fillStyle = hex;
              activeFill = hex;
            }
            const sx = originX + (chunkBaseX + lx) * ZOOM;
            ctx.fillRect(sx, sy, ZOOM, ZOOM);
          }
        }
      }
    }

    if (hoveredPixel) {
      const sx = originX + hoveredPixel.x * ZOOM;
      const sy = originY + hoveredPixel.y * ZOOM;
      ctx.strokeStyle = '#18181b';
      ctx.lineWidth = 1;
      ctx.strokeRect(sx + 0.5, sy + 0.5, ZOOM - 1, ZOOM - 1);
      ctx.strokeStyle = '#ffffff';
      ctx.strokeRect(sx + 1.5, sy + 1.5, ZOOM - 3, ZOOM - 3);
    }
  }

  return { visibleBounds, screenToWorld, render };
}
