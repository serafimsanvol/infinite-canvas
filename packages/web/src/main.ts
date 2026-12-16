import {
  decodeBase64Chunk,
  pixelToChunk,
  type ChunkPayload,
  type SsePixelEvent,
} from '@infinite-canvas/shared';
import { ApiError, postPixel } from './api.ts';
import { createChunkCache } from './cache.ts';
import { createNetworkSync, shouldApplyPixelEvent } from './network.ts';
import { createPendingPixelTracker } from './optimistic.ts';
import { computeMinZoom, createRenderer } from './renderer.ts';
import { formatCameraHash, initHud, parseCameraHash, requireEl } from './ui.ts';

const DEFAULT_COLOR = 3; // #222222 (black)
const DRAG_THRESHOLD_PX = 4;
const HASH_SYNC_DEBOUNCE_MS = 200;
const WHEEL_ZOOM_SENSITIVITY = 0.0018;
const MAX_WHEEL_DELTA = 250;

const canvas = requireEl('canvas', HTMLCanvasElement);
const initialCamera = parseCameraHash(
  window.location.hash,
  computeMinZoom(window.innerWidth, window.innerHeight),
);

const cache = createChunkCache();
const pendingPixels = createPendingPixelTracker();
const renderer = createRenderer(canvas, cache, initialCamera ?? undefined);

let selectedColor = DEFAULT_COLOR;
let hashSyncTimer: number | null = null;
let drag: {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  lastX: number;
  lastY: number;
  moved: boolean;
} | null = null;

function clearHashSyncTimer(): void {
  if (hashSyncTimer !== null) {
    window.clearTimeout(hashSyncTimer);
    hashSyncTimer = null;
  }
}

function writeHash(mode: 'replace' | 'push'): void {
  const nextHash = formatCameraHash(renderer.camera);
  if (window.location.hash === nextHash) {
    return;
  }
  if (mode === 'push') {
    window.history.pushState(null, '', nextHash);
  } else {
    window.history.replaceState(null, '', nextHash);
  }
}

function syncCameraChange(mode: 'debounced' | 'push' | 'from-hash'): void {
  const { x, y, zoom } = renderer.camera;
  hud.setZoom(zoom);
  hud.setJumpInputs(x, y);

  if (mode === 'debounced') {
    clearHashSyncTimer();
    hashSyncTimer = window.setTimeout(() => {
      hashSyncTimer = null;
      writeHash('replace');
    }, HASH_SYNC_DEBOUNCE_MS);
    network.scheduleViewportSync(renderer.visibleBounds);
    return;
  }

  clearHashSyncTimer();
  hud.setCoords(Math.round(x), Math.round(y));
  if (mode === 'push') {
    writeHash('push');
  }
  network.syncViewportNow(renderer.visibleBounds);
}

const hud = initHud({
  initialColor: selectedColor,
  onSelectColor: (color) => {
    selectedColor = color;
  },
  onJump: (x, y) => {
    renderer.setCamera(x, y);
    syncCameraChange('push');
  },
});

function applyChunksLoaded(chunks: ChunkPayload[]): void {
  const bounds = renderer.visibleBounds;
  for (const chunk of chunks) {
    cache.setChunk(chunk.cx, chunk.cy, chunk.ver, decodeBase64Chunk(chunk.data), bounds);
    for (const pending of pendingPixels.reconcileChunk(chunk.cx, chunk.cy, chunk.ver)) {
      cache.setPixel(pending.x, pending.y, pending.color, bounds);
    }
  }
  hud.showNotice('');
  renderer.requestRedraw();
}

function applyLivePixel(event: SsePixelEvent): void {
  if (!shouldApplyPixelEvent(event.ver, cache.getVersion(event.cx, event.cy))) {
    return;
  }
  cache.setPixel(event.x, event.y, event.color, renderer.visibleBounds, event.ver);
  pendingPixels.onSsePixel(event.x, event.y, event.ver);
  renderer.requestRedraw();
}

const network = createNetworkSync({
  getKnownVersions: (bounds) => cache.getKnownVersions(bounds),
  onConnectionStateChange: (state) => hud.setConnectionState(state),
  onChunksLoaded: applyChunksLoaded,
  onPixel: applyLivePixel,
  onSyncError: (message) => hud.showNotice(`Load failed: ${message}`),
});

async function paintPixel(x: number, y: number, color: number): Promise<void> {
  if (hud.isCoolingDown()) {
    return;
  }
  const prevColor = cache.getPixelColor(x, y);
  if (prevColor === color) {
    return;
  }

  const { cx, cy } = pixelToChunk(x, y);
  const pending = pendingPixels.record(x, y, cx, cy, prevColor, color, cache.getVersion(cx, cy));
  cache.setPixel(x, y, color, renderer.visibleBounds);
  renderer.requestRedraw();

  try {
    const result = await postPixel(x, y, color);
    pendingPixels.confirm(x, y, pending.seq);
    if (result.cooldownMs > 0) {
      hud.startCooldown(result.cooldownMs, false);
    }
  } catch (err: unknown) {
    const reverted = pendingPixels.rollback(x, y, pending.seq);
    if (reverted) {
      cache.setPixel(reverted.x, reverted.y, reverted.prevColor, renderer.visibleBounds);
      renderer.requestRedraw();
    }

    if (err instanceof ApiError && err.status === 429 && err.retryAfterMs !== null) {
      hud.startCooldown(err.retryAfterMs, true);
    } else {
      const msg = err instanceof Error ? err.message : 'unknown error';
      hud.showNotice(`Paint failed: ${msg}`);
    }
  }
}

function updateHover(clientX: number, clientY: number): void {
  const next = renderer.screenToWorld(clientX, clientY);
  if (renderer.setHoveredPixel(next) && next) {
    hud.setCoords(next.x, next.y);
  }
}

function normalizeWheelDelta(event: WheelEvent): number {
  let delta = event.deltaY;
  if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) {
    delta *= 16;
  } else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
    delta *= window.innerHeight;
  }
  return Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, delta));
}

canvas.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) {
    return;
  }
  drag = {
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    lastX: event.clientX,
    lastY: event.clientY,
    moved: false,
  };
  canvas.setPointerCapture(event.pointerId);
});

canvas.addEventListener('pointermove', (event) => {
  if (drag && drag.pointerId === event.pointerId) {
    if (
      !drag.moved &&
      Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > DRAG_THRESHOLD_PX
    ) {
      drag.moved = true;
      canvas.classList.add('is-dragging');
      renderer.setHoveredPixel(null);
    }

    if (drag.moved) {
      const dx = event.clientX - drag.lastX;
      const dy = event.clientY - drag.lastY;
      drag.lastX = event.clientX;
      drag.lastY = event.clientY;
      if (renderer.panBy(dx, dy)) {
        syncCameraChange('debounced');
      }
      return;
    }
  }

  updateHover(event.clientX, event.clientY);
});

function endDrag(event: PointerEvent, allowPaint: boolean): void {
  if (!drag || drag.pointerId !== event.pointerId) {
    return;
  }
  const wasDragged = drag.moved;
  drag = null;
  canvas.classList.remove('is-dragging');
  if (canvas.hasPointerCapture(event.pointerId)) {
    canvas.releasePointerCapture(event.pointerId);
  }

  if (allowPaint && !wasDragged) {
    const target = renderer.screenToWorld(event.clientX, event.clientY);
    if (target) {
      renderer.setHoveredPixel(target);
      hud.setCoords(target.x, target.y);
      void paintPixel(target.x, target.y, selectedColor);
    }
    return;
  }

  if (allowPaint) {
    updateHover(event.clientX, event.clientY);
  }
}

canvas.addEventListener('pointerup', (event) => endDrag(event, true));
canvas.addEventListener('pointercancel', (event) => endDrag(event, false));
canvas.addEventListener('pointerleave', () => {
  if (!drag?.moved) {
    renderer.setHoveredPixel(null);
  }
});

canvas.addEventListener(
  'wheel',
  (event) => {
    event.preventDefault();
    const factor = Math.exp(-normalizeWheelDelta(event) * WHEEL_ZOOM_SENSITIVITY);
    if (renderer.zoomAt(event.clientX, event.clientY, factor)) {
      updateHover(event.clientX, event.clientY);
      syncCameraChange('debounced');
    }
  },
  { passive: false },
);

window.addEventListener('resize', () => {
  if (renderer.resize()) {
    syncCameraChange('debounced');
  }
});

function applyLocationHash(): void {
  const parsed = parseCameraHash(window.location.hash, renderer.minZoom);
  if (parsed && renderer.setCamera(parsed.x, parsed.y, parsed.zoom)) {
    syncCameraChange('from-hash');
  }
}

window.addEventListener('hashchange', applyLocationHash);
window.addEventListener('popstate', applyLocationHash);

window.addEventListener('beforeunload', () => {
  clearHashSyncTimer();
  hud.destroy();
  network.close();
  renderer.destroy();
  cache.clear();
});

hud.setCoords(Math.round(renderer.camera.x), Math.round(renderer.camera.y));
hud.setZoom(renderer.camera.zoom);
hud.setJumpInputs(renderer.camera.x, renderer.camera.y);
if (!initialCamera) {
  writeHash('replace');
}

network.start(renderer.visibleBounds);
renderer.requestRedraw();
