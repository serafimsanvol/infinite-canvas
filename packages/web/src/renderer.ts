import {
  CHUNK_COORD_MAX,
  CHUNK_COORD_MIN,
  CHUNK_SIZE,
  INT32_MAX,
  INT32_MIN,
  MAX_CHUNKS_PER_REQUEST,
  MAX_VISIBLE_PIXELS,
  MAX_ZOOM,
  MIN_ZOOM,
  PALETTE,
  type ViewportBounds,
} from '@infinite-canvas/shared';
import type { ChunkCache } from './cache.ts';

export const DEFAULT_ZOOM = 10;
export const PIXEL_GRID_MIN_ZOOM = 12;

export interface WorldPoint {
  x: number;
  y: number;
}

export interface CameraState {
  x: number;
  y: number;
  zoom: number;
}

export function clamp(value: number, min: number, max: number): number {
  const clamped = Math.min(max, Math.max(min, value));
  return clamped === 0 ? 0 : clamped;
}

export function computeMinZoom(viewportWidth: number, viewportHeight: number): number {
  const safeW = Math.max(1, viewportWidth);
  const safeH = Math.max(1, viewportHeight);
  let minZoom = Math.max(MIN_ZOOM, Math.sqrt((safeW * safeH) / MAX_VISIBLE_PIXELS));

  while (minZoom < MAX_ZOOM) {
    const chunksX = Math.ceil(safeW / minZoom / CHUNK_SIZE) + 1;
    const chunksY = Math.ceil(safeH / minZoom / CHUNK_SIZE) + 1;
    if (chunksX * chunksY <= MAX_CHUNKS_PER_REQUEST) {
      break;
    }
    minZoom *= 1.05;
  }

  return Math.min(minZoom, MAX_ZOOM);
}

export function clampZoom(zoom: number, minZoom: number): number {
  return clamp(Number.isFinite(zoom) ? zoom : DEFAULT_ZOOM, minZoom, MAX_ZOOM);
}

function screenToWorldX(
  localX: number,
  camera: Readonly<CameraState>,
  viewportWidth: number,
): number {
  return (localX - viewportWidth / 2) / camera.zoom + camera.x;
}

function screenToWorldY(
  localY: number,
  camera: Readonly<CameraState>,
  viewportHeight: number,
): number {
  return (localY - viewportHeight / 2) / camera.zoom + camera.y;
}

export function computeVisibleBounds(
  camera: Readonly<CameraState>,
  viewportWidth: number,
  viewportHeight: number,
): ViewportBounds {
  const safeW = Math.max(1, viewportWidth);
  const safeH = Math.max(1, viewportHeight);

  const minWorldX = clamp(Math.floor(screenToWorldX(0, camera, safeW)), INT32_MIN, INT32_MAX);
  const maxWorldX = Math.max(
    minWorldX,
    clamp(Math.floor(screenToWorldX(safeW - 1, camera, safeW)), INT32_MIN, INT32_MAX),
  );
  const minWorldY = clamp(Math.floor(screenToWorldY(0, camera, safeH)), INT32_MIN, INT32_MAX);
  const maxWorldY = Math.max(
    minWorldY,
    clamp(Math.floor(screenToWorldY(safeH - 1, camera, safeH)), INT32_MIN, INT32_MAX),
  );

  return {
    minCx: clamp(Math.floor(minWorldX / CHUNK_SIZE), CHUNK_COORD_MIN, CHUNK_COORD_MAX),
    maxCx: clamp(Math.floor(maxWorldX / CHUNK_SIZE), CHUNK_COORD_MIN, CHUNK_COORD_MAX),
    minCy: clamp(Math.floor(minWorldY / CHUNK_SIZE), CHUNK_COORD_MIN, CHUNK_COORD_MAX),
    maxCy: clamp(Math.floor(maxWorldY / CHUNK_SIZE), CHUNK_COORD_MIN, CHUNK_COORD_MAX),
  };
}

export function zoomCameraAt(
  camera: Readonly<CameraState>,
  localX: number,
  localY: number,
  factor: number,
  viewportWidth: number,
  viewportHeight: number,
): CameraState {
  const nextZoom = clampZoom(camera.zoom * factor, computeMinZoom(viewportWidth, viewportHeight));
  if (nextZoom === camera.zoom) {
    return { ...camera };
  }

  const offsetX = localX - viewportWidth / 2;
  const offsetY = localY - viewportHeight / 2;
  const anchorX = screenToWorldX(localX, camera, viewportWidth);
  const anchorY = screenToWorldY(localY, camera, viewportHeight);

  return {
    x: clamp(anchorX - offsetX / nextZoom, INT32_MIN, INT32_MAX),
    y: clamp(anchorY - offsetY / nextZoom, INT32_MIN, INT32_MAX),
    zoom: nextZoom,
  };
}

export function createRenderer(
  canvas: HTMLCanvasElement,
  cache: ChunkCache,
  initialCamera?: Partial<CameraState>,
) {
  const rawCtx = canvas.getContext('2d');
  if (!rawCtx) {
    throw new Error('Unable to acquire 2D canvas context');
  }
  const ctx: CanvasRenderingContext2D = rawCtx;

  let viewportWidth = Math.max(1, window.innerWidth);
  let viewportHeight = Math.max(1, window.innerHeight);
  let minZoom = computeMinZoom(viewportWidth, viewportHeight);

  let camera: CameraState = {
    x: clamp(initialCamera?.x ?? 0, INT32_MIN, INT32_MAX),
    y: clamp(initialCamera?.y ?? 0, INT32_MIN, INT32_MAX),
    zoom: clampZoom(initialCamera?.zoom ?? DEFAULT_ZOOM, minZoom),
  };
  let visibleBounds = computeVisibleBounds(camera, viewportWidth, viewportHeight);
  let hoveredPixel: WorldPoint | null = null;
  let needsRedraw = false;
  let rafId: number | null = null;

  const worldToScreenX = (wx: number): number => (wx - camera.x) * camera.zoom + viewportWidth / 2;
  const worldToScreenY = (wy: number): number => (wy - camera.y) * camera.zoom + viewportHeight / 2;

  function syncCanvasSize(): void {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(viewportWidth * dpr);
    canvas.height = Math.round(viewportHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;
  }

  function applyCamera(x: number, y: number, zoom = camera.zoom): boolean {
    const nextX = clamp(x, INT32_MIN, INT32_MAX);
    const nextY = clamp(y, INT32_MIN, INT32_MAX);
    const nextZoom = clampZoom(zoom, minZoom);
    if (nextX === camera.x && nextY === camera.y && nextZoom === camera.zoom) {
      return false;
    }
    camera = { x: nextX, y: nextY, zoom: nextZoom };
    visibleBounds = computeVisibleBounds(camera, viewportWidth, viewportHeight);
    requestRedraw();
    return true;
  }

  function drawPixelGrid(): void {
    if (camera.zoom < PIXEL_GRID_MIN_ZOOM) {
      return;
    }

    const startX = Math.ceil(screenToWorldX(0, camera, viewportWidth));
    const endX = Math.floor(screenToWorldX(viewportWidth, camera, viewportWidth));
    const startY = Math.ceil(screenToWorldY(0, camera, viewportHeight));
    const endY = Math.floor(screenToWorldY(viewportHeight, camera, viewportHeight));

    ctx.beginPath();
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.08)';
    ctx.lineWidth = 1;

    for (let x = startX; x <= endX; x++) {
      const sx = Math.round(worldToScreenX(x)) + 0.5;
      ctx.moveTo(sx, 0);
      ctx.lineTo(sx, viewportHeight);
    }
    for (let y = startY; y <= endY; y++) {
      const sy = Math.round(worldToScreenY(y)) + 0.5;
      ctx.moveTo(0, sy);
      ctx.lineTo(viewportWidth, sy);
    }
    ctx.stroke();
  }

  function drawOriginAxes(): void {
    const axisX = Math.round(worldToScreenX(0));
    const axisY = Math.round(worldToScreenY(0));
    ctx.fillStyle = 'rgba(0, 0, 0, 0.18)';

    if (axisX >= -1 && axisX <= viewportWidth) {
      ctx.fillRect(axisX, 0, 1, viewportHeight);
    }
    if (axisY >= -1 && axisY <= viewportHeight) {
      ctx.fillRect(0, axisY, viewportWidth, 1);
    }
  }

  function drawHoverOutline(): void {
    if (!hoveredPixel) {
      return;
    }
    const x0 = Math.round(worldToScreenX(hoveredPixel.x));
    const y0 = Math.round(worldToScreenY(hoveredPixel.y));
    const w = Math.round(worldToScreenX(hoveredPixel.x + 1)) - x0;
    const h = Math.round(worldToScreenY(hoveredPixel.y + 1)) - y0;
    if (w < 2 || h < 2) {
      return;
    }

    ctx.lineWidth = 1;
    ctx.strokeStyle = '#18181b';
    ctx.strokeRect(x0 + 0.5, y0 + 0.5, w - 1, h - 1);
    if (w >= 4 && h >= 4) {
      ctx.strokeStyle = '#ffffff';
      ctx.strokeRect(x0 + 1.5, y0 + 1.5, w - 3, h - 3);
    }
  }

  function draw(): void {
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = PALETTE[0];
    ctx.fillRect(0, 0, viewportWidth, viewportHeight);

    for (let cy = visibleBounds.minCy; cy <= visibleBounds.maxCy; cy++) {
      const y0 = Math.round(worldToScreenY(cy * CHUNK_SIZE));
      const drawHeight = Math.round(worldToScreenY((cy + 1) * CHUNK_SIZE)) - y0;

      for (let cx = visibleBounds.minCx; cx <= visibleBounds.maxCx; cx++) {
        const entry = cache.get(cx, cy);
        if (!entry) {
          continue;
        }
        const x0 = Math.round(worldToScreenX(cx * CHUNK_SIZE));
        const drawWidth = Math.round(worldToScreenX((cx + 1) * CHUNK_SIZE)) - x0;
        entry.surface.drawTo(ctx, x0, y0, drawWidth, drawHeight);
      }
    }

    drawPixelGrid();
    drawOriginAxes();
    drawHoverOutline();
  }

  function requestRedraw(): void {
    needsRedraw = true;
    if (rafId === null) {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (!needsRedraw) {
          return;
        }
        needsRedraw = false;
        draw();
      });
    }
  }

  syncCanvasSize();

  return {
    get camera(): Readonly<CameraState> {
      return camera;
    },
    get visibleBounds(): ViewportBounds {
      return visibleBounds;
    },
    get minZoom(): number {
      return minZoom;
    },
    resize(): boolean {
      const nextW = Math.max(1, window.innerWidth);
      const nextH = Math.max(1, window.innerHeight);
      if (nextW === viewportWidth && nextH === viewportHeight) {
        return false;
      }
      viewportWidth = nextW;
      viewportHeight = nextH;
      minZoom = computeMinZoom(viewportWidth, viewportHeight);
      camera = { ...camera, zoom: clampZoom(camera.zoom, minZoom) };
      syncCanvasSize();
      visibleBounds = computeVisibleBounds(camera, viewportWidth, viewportHeight);
      requestRedraw();
      return true;
    },
    panBy(deltaScreenX: number, deltaScreenY: number): boolean {
      if (deltaScreenX === 0 && deltaScreenY === 0) {
        return false;
      }
      return applyCamera(
        camera.x - deltaScreenX / camera.zoom,
        camera.y - deltaScreenY / camera.zoom,
      );
    },
    zoomAt(clientX: number, clientY: number, factor: number): boolean {
      const rect = canvas.getBoundingClientRect();
      const next = zoomCameraAt(
        camera,
        clientX - rect.left,
        clientY - rect.top,
        factor,
        viewportWidth,
        viewportHeight,
      );
      return applyCamera(next.x, next.y, next.zoom);
    },
    setCamera: applyCamera,
    setHoveredPixel(pixel: WorldPoint | null): boolean {
      if (hoveredPixel?.x === pixel?.x && hoveredPixel?.y === pixel?.y) {
        return false;
      }
      hoveredPixel = pixel;
      requestRedraw();
      return true;
    },
    screenToWorld(clientX: number, clientY: number): WorldPoint | null {
      const rect = canvas.getBoundingClientRect();
      const wx = Math.floor(screenToWorldX(clientX - rect.left, camera, viewportWidth));
      const wy = Math.floor(screenToWorldY(clientY - rect.top, camera, viewportHeight));
      if (wx < INT32_MIN || wx > INT32_MAX || wy < INT32_MIN || wy > INT32_MAX) {
        return null;
      }
      return { x: wx === 0 ? 0 : wx, y: wy === 0 ? 0 : wy };
    },
    requestRedraw,
    destroy(): void {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      needsRedraw = false;
    },
  };
}

export type CanvasRenderer = ReturnType<typeof createRenderer>;
