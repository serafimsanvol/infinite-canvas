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

export function clampWorldCoord(value: number): number {
  if (value < INT32_MIN) {
    return INT32_MIN;
  }
  if (value > INT32_MAX) {
    return INT32_MAX;
  }
  return value === 0 ? 0 : value;
}

function clampChunkCoord(value: number): number {
  if (value < CHUNK_COORD_MIN) {
    return CHUNK_COORD_MIN;
  }
  if (value > CHUNK_COORD_MAX) {
    return CHUNK_COORD_MAX;
  }
  return value === 0 ? 0 : value;
}

export function computeMinZoom(viewportWidth: number, viewportHeight: number): number {
  const safeW = Math.max(1, viewportWidth);
  const safeH = Math.max(1, viewportHeight);
  let minZoom = Math.max(MIN_ZOOM, Math.sqrt((safeW * safeH) / MAX_VISIBLE_PIXELS));

  while (minZoom < MAX_ZOOM) {
    const maxChunksX = Math.ceil(safeW / minZoom / CHUNK_SIZE) + 1;
    const maxChunksY = Math.ceil(safeH / minZoom / CHUNK_SIZE) + 1;
    if (
      maxChunksX <= MAX_CHUNKS_PER_REQUEST &&
      maxChunksY <= MAX_CHUNKS_PER_REQUEST &&
      maxChunksX * maxChunksY <= MAX_CHUNKS_PER_REQUEST
    ) {
      break;
    }
    minZoom *= 1.05;
  }

  return Math.min(minZoom, MAX_ZOOM);
}

export function clampZoom(zoom: number, minZoom: number): number {
  if (!Number.isFinite(zoom)) {
    return Math.max(minZoom, Math.min(DEFAULT_ZOOM, MAX_ZOOM));
  }
  if (zoom < minZoom) {
    return minZoom;
  }
  if (zoom > MAX_ZOOM) {
    return MAX_ZOOM;
  }
  return zoom;
}

export function computeVisibleBounds(
  camera: Readonly<CameraState>,
  viewportWidth: number,
  viewportHeight: number,
): ViewportBounds {
  const safeW = Math.max(1, viewportWidth);
  const safeH = Math.max(1, viewportHeight);
  const halfW = safeW / 2;
  const halfH = safeH / 2;

  const minWorldX = clampWorldCoord(Math.floor(-halfW / camera.zoom + camera.x));
  const maxWorldX = Math.max(
    minWorldX,
    clampWorldCoord(Math.floor((safeW - 1 - halfW) / camera.zoom + camera.x)),
  );
  const minWorldY = clampWorldCoord(Math.floor(-halfH / camera.zoom + camera.y));
  const maxWorldY = Math.max(
    minWorldY,
    clampWorldCoord(Math.floor((safeH - 1 - halfH) / camera.zoom + camera.y)),
  );

  return {
    minCx: clampChunkCoord(Math.floor(minWorldX / CHUNK_SIZE)),
    maxCx: clampChunkCoord(Math.floor(maxWorldX / CHUNK_SIZE)),
    minCy: clampChunkCoord(Math.floor(minWorldY / CHUNK_SIZE)),
    maxCy: clampChunkCoord(Math.floor(maxWorldY / CHUNK_SIZE)),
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
  const minZoom = computeMinZoom(viewportWidth, viewportHeight);
  const nextZoom = clampZoom(camera.zoom * factor, minZoom);
  if (nextZoom === camera.zoom) {
    return { x: camera.x, y: camera.y, zoom: camera.zoom };
  }

  const offsetX = localX - viewportWidth / 2;
  const offsetY = localY - viewportHeight / 2;
  const anchorX = offsetX / camera.zoom + camera.x;
  const anchorY = offsetY / camera.zoom + camera.y;

  return {
    x: clampWorldCoord(anchorX - offsetX / nextZoom),
    y: clampWorldCoord(anchorY - offsetY / nextZoom),
    zoom: nextZoom,
  };
}

export function parseInt32Input(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < INT32_MIN || value > INT32_MAX) {
    return null;
  }
  return value === 0 ? 0 : value;
}

export function formatZoomLabel(zoom: number): string {
  const rounded = Math.round(zoom * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}×` : `${rounded.toFixed(1)}×`;
}

export function formatCameraHash(camera: Readonly<CameraState>): string {
  const x = clampWorldCoord(Math.round(camera.x));
  const y = clampWorldCoord(Math.round(camera.y));
  const roundedZoom = Math.round(camera.zoom * 10) / 10;
  const z = Number.isInteger(roundedZoom) ? String(roundedZoom) : roundedZoom.toFixed(1);
  return `#${x},${y},${z}`;
}

export function parseCameraHash(hash: string, minZoom: number): CameraState | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (raw.length === 0) {
    return null;
  }
  const parts = raw.split(',');
  if (parts.length < 2 || parts.length > 3) {
    return null;
  }

  const [rawX, rawY, rawZ] = parts;
  if (rawX === undefined || rawY === undefined) {
    return null;
  }

  const x = parseInt32Input(rawX);
  const y = parseInt32Input(rawY);
  if (x === null || y === null) {
    return null;
  }

  let zoom = clampZoom(DEFAULT_ZOOM, minZoom);
  if (rawZ !== undefined) {
    const trimmedZ = rawZ.trim();
    if (trimmedZ.length === 0) {
      return null;
    }
    const parsedZ = Number(trimmedZ);
    if (!Number.isFinite(parsedZ) || parsedZ <= 0) {
      return null;
    }
    zoom = clampZoom(parsedZ, minZoom);
  }

  return { x, y, zoom };
}

export interface CanvasRenderer {
  readonly camera: Readonly<CameraState>;
  readonly visibleBounds: ViewportBounds;
  readonly minZoom: number;
  resize(): boolean;
  panBy(deltaScreenX: number, deltaScreenY: number): boolean;
  zoomAt(clientX: number, clientY: number, factor: number): boolean;
  setCamera(x: number, y: number, zoom?: number): boolean;
  setHoveredPixel(pixel: WorldPoint | null): void;
  screenToWorld(clientX: number, clientY: number): WorldPoint | null;
  requestRedraw(): void;
  destroy(): void;
}

export function createRenderer(
  canvas: HTMLCanvasElement,
  cache: ChunkCache,
  initialCamera?: Partial<CameraState>,
): CanvasRenderer {
  const rawCtx = canvas.getContext('2d');
  if (!rawCtx) {
    throw new Error('Unable to acquire 2D canvas context');
  }
  const ctx: CanvasRenderingContext2D = rawCtx;

  let viewportWidth = Math.max(1, window.innerWidth);
  let viewportHeight = Math.max(1, window.innerHeight);
  let minZoom = computeMinZoom(viewportWidth, viewportHeight);

  let camera: CameraState = {
    x: clampWorldCoord(initialCamera?.x ?? 0),
    y: clampWorldCoord(initialCamera?.y ?? 0),
    zoom: clampZoom(initialCamera?.zoom ?? DEFAULT_ZOOM, minZoom),
  };
  let visibleBounds = computeVisibleBounds(camera, viewportWidth, viewportHeight);
  let hoveredPixel: WorldPoint | null = null;
  let needsRedraw = false;
  let rafId: number | null = null;

  function syncCanvasSize(): void {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(viewportWidth * dpr);
    canvas.height = Math.round(viewportHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;
  }

  function updateBounds(): void {
    visibleBounds = computeVisibleBounds(camera, viewportWidth, viewportHeight);
  }

  function worldToScreenX(wx: number): number {
    return (wx - camera.x) * camera.zoom + viewportWidth / 2;
  }

  function worldToScreenY(wy: number): number {
    return (wy - camera.y) * camera.zoom + viewportHeight / 2;
  }

  function drawPixelGrid(): void {
    if (camera.zoom < PIXEL_GRID_MIN_ZOOM) {
      return;
    }

    const startX = Math.ceil(-viewportWidth / (2 * camera.zoom) + camera.x);
    const endX = Math.floor(viewportWidth / (2 * camera.zoom) + camera.x);
    const startY = Math.ceil(-viewportHeight / (2 * camera.zoom) + camera.y);
    const endY = Math.floor(viewportHeight / (2 * camera.zoom) + camera.y);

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
    const x1 = Math.round(worldToScreenX(hoveredPixel.x + 1));
    const y1 = Math.round(worldToScreenY(hoveredPixel.y + 1));
    const w = x1 - x0;
    const h = y1 - y0;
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
      const y1 = Math.round(worldToScreenY((cy + 1) * CHUNK_SIZE));
      const drawHeight = y1 - y0;

      for (let cx = visibleBounds.minCx; cx <= visibleBounds.maxCx; cx++) {
        const entry = cache.get(cx, cy);
        if (!entry) {
          continue;
        }
        const x0 = Math.round(worldToScreenX(cx * CHUNK_SIZE));
        const x1 = Math.round(worldToScreenX((cx + 1) * CHUNK_SIZE));
        const drawWidth = x1 - x0;
        ctx.drawImage(entry.canvas, x0, y0, drawWidth, drawHeight);
      }
    }

    drawPixelGrid();
    drawOriginAxes();
    drawHoverOutline();
  }

  function flushFrame(): void {
    rafId = null;
    if (!needsRedraw) {
      return;
    }
    needsRedraw = false;
    draw();
  }

  function requestRedraw(): void {
    needsRedraw = true;
    if (rafId === null) {
      rafId = window.requestAnimationFrame(flushFrame);
    }
  }

  function resize(): boolean {
    const nextW = Math.max(1, window.innerWidth);
    const nextH = Math.max(1, window.innerHeight);
    if (nextW === viewportWidth && nextH === viewportHeight) {
      return false;
    }
    viewportWidth = nextW;
    viewportHeight = nextH;
    minZoom = computeMinZoom(viewportWidth, viewportHeight);
    camera = {
      x: camera.x,
      y: camera.y,
      zoom: clampZoom(camera.zoom, minZoom),
    };
    syncCanvasSize();
    updateBounds();
    requestRedraw();
    return true;
  }

  function panBy(deltaScreenX: number, deltaScreenY: number): boolean {
    if (deltaScreenX === 0 && deltaScreenY === 0) {
      return false;
    }
    const nextX = clampWorldCoord(camera.x - deltaScreenX / camera.zoom);
    const nextY = clampWorldCoord(camera.y - deltaScreenY / camera.zoom);
    if (nextX === camera.x && nextY === camera.y) {
      return false;
    }
    camera = { x: nextX, y: nextY, zoom: camera.zoom };
    updateBounds();
    requestRedraw();
    return true;
  }

  function zoomAt(clientX: number, clientY: number, factor: number): boolean {
    const rect = canvas.getBoundingClientRect();
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    const next = zoomCameraAt(camera, localX, localY, factor, viewportWidth, viewportHeight);
    if (next.x === camera.x && next.y === camera.y && next.zoom === camera.zoom) {
      return false;
    }
    camera = next;
    updateBounds();
    requestRedraw();
    return true;
  }

  function setCamera(x: number, y: number, zoom?: number): boolean {
    const nextX = clampWorldCoord(x);
    const nextY = clampWorldCoord(y);
    const nextZoom = zoom === undefined ? camera.zoom : clampZoom(zoom, minZoom);
    if (nextX === camera.x && nextY === camera.y && nextZoom === camera.zoom) {
      return false;
    }
    camera = { x: nextX, y: nextY, zoom: nextZoom };
    updateBounds();
    requestRedraw();
    return true;
  }

  function setHoveredPixel(pixel: WorldPoint | null): void {
    if (
      (hoveredPixel === null && pixel === null) ||
      (hoveredPixel !== null &&
        pixel !== null &&
        hoveredPixel.x === pixel.x &&
        hoveredPixel.y === pixel.y)
    ) {
      return;
    }
    hoveredPixel = pixel;
    requestRedraw();
  }

  function screenToWorld(clientX: number, clientY: number): WorldPoint | null {
    const rect = canvas.getBoundingClientRect();
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    const wx = Math.floor((localX - viewportWidth / 2) / camera.zoom + camera.x);
    const wy = Math.floor((localY - viewportHeight / 2) / camera.zoom + camera.y);
    if (wx < INT32_MIN || wx > INT32_MAX || wy < INT32_MIN || wy > INT32_MAX) {
      return null;
    }
    return { x: wx === 0 ? 0 : wx, y: wy === 0 ? 0 : wy };
  }

  function destroy(): void {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    needsRedraw = false;
  }

  syncCanvasSize();

  return {
    get camera() {
      return camera;
    },
    get visibleBounds() {
      return visibleBounds;
    },
    get minZoom() {
      return minZoom;
    },
    resize,
    panBy,
    zoomAt,
    setCamera,
    setHoveredPixel,
    screenToWorld,
    requestRedraw,
    destroy,
  };
}
