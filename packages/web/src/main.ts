import {
  decodeBase64Chunk,
  pixelToChunk,
  type ChunkPayload,
  type SsePixelEvent,
} from '@infinite-canvas/shared';
import { ApiError, postPixel } from './api.ts';
import { createOffscreenChunkCache } from './cache.ts';
import { createNetworkSync, shouldApplyPixelEvent } from './network.ts';
import { createPendingPixelTracker } from './optimistic.ts';
import {
  computeMinZoom,
  createRenderer,
  formatCameraHash,
  parseCameraHash,
  type WorldPoint,
} from './renderer.ts';
import { initHud } from './ui.ts';

const DEFAULT_COLOR = 3; // #222222 (black)
const DRAG_THRESHOLD_PX = 4;
const HASH_SYNC_DEBOUNCE_MS = 200;
const NOTICE_DURATION_MS = 4_000;
const WHEEL_ZOOM_SENSITIVITY = 0.0018;
const MAX_WHEEL_DELTA = 250;

const canvasEl = document.getElementById('canvas');
const paletteEl = document.getElementById('palette');
const coordsEl = document.getElementById('coords');
const zoomEl = document.getElementById('zoom');
const jumpFormEl = document.getElementById('jump-form');
const jumpXEl = document.getElementById('jump-x');
const jumpYEl = document.getElementById('jump-y');
const jumpErrorEl = document.getElementById('jump-error');
const sseStatusEl = document.getElementById('sse-status');
const sseLabelEl = document.getElementById('sse-label');
const cooldownEl = document.getElementById('cooldown');
const noticeEl = document.getElementById('notice');

if (
  !(canvasEl instanceof HTMLCanvasElement) ||
  !(paletteEl instanceof HTMLElement) ||
  !(coordsEl instanceof HTMLElement) ||
  !(zoomEl instanceof HTMLElement) ||
  !(jumpFormEl instanceof HTMLFormElement) ||
  !(jumpXEl instanceof HTMLInputElement) ||
  !(jumpYEl instanceof HTMLInputElement) ||
  !(jumpErrorEl instanceof HTMLElement) ||
  !(sseStatusEl instanceof HTMLElement) ||
  !(sseLabelEl instanceof HTMLElement) ||
  !(cooldownEl instanceof HTMLElement) ||
  !(noticeEl instanceof HTMLElement)
) {
  throw new Error('Missing required canvas UI elements');
}

const canvas: HTMLCanvasElement = canvasEl;

const initialMinZoom = computeMinZoom(window.innerWidth, window.innerHeight);
const initialCamera = parseCameraHash(window.location.hash, initialMinZoom);

const cache = createOffscreenChunkCache();
const pendingPixels = createPendingPixelTracker();
const renderer = createRenderer(canvas, cache, initialCamera ?? undefined);

let selectedColor = DEFAULT_COLOR;
let hoveredPixel: WorldPoint | null = null;
let cooldownTimer: number | null = null;
let cooldownDeadline = 0;
let hashSyncTimer: number | null = null;
let noticeTimer: number | null = null;

interface DragState {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  lastX: number;
  lastY: number;
  moved: boolean;
}

let dragState: DragState | null = null;

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown error';
}

function clearCooldownTimer(): void {
  if (cooldownTimer !== null) {
    window.clearInterval(cooldownTimer);
    cooldownTimer = null;
  }
  cooldownDeadline = 0;
}

function clearHashSyncTimer(): void {
  if (hashSyncTimer !== null) {
    window.clearTimeout(hashSyncTimer);
    hashSyncTimer = null;
  }
}

function clearNoticeTimer(): void {
  if (noticeTimer !== null) {
    window.clearTimeout(noticeTimer);
    noticeTimer = null;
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

function scheduleHashReplace(): void {
  clearHashSyncTimer();
  hashSyncTimer = window.setTimeout(() => {
    hashSyncTimer = null;
    writeHash('replace');
  }, HASH_SYNC_DEBOUNCE_MS);
}

const hud = initHud({
  paletteEl,
  coordsEl,
  zoomEl,
  jumpFormEl,
  jumpXEl,
  jumpYEl,
  jumpErrorEl,
  sseStatusEl,
  sseLabelEl,
  cooldownEl,
  noticeEl,
  initialColor: selectedColor,
  onSelectColor: (color) => {
    selectedColor = color;
  },
  onJump: (x, y) => {
    clearHashSyncTimer();
    renderer.setCamera(x, y);
    hud.setCoords(x, y);
    hud.setZoom(renderer.camera.zoom);
    writeHash('push');
    network.syncViewportNow(renderer.visibleBounds);
  },
});

function showNotice(message: string): void {
  clearNoticeTimer();
  hud.setNotice(message);
  if (message.length > 0) {
    noticeTimer = window.setTimeout(() => {
      noticeTimer = null;
      hud.setNotice('');
    }, NOTICE_DURATION_MS);
  }
}

function showCooldownCountdown(durationMs: number, isError: boolean): void {
  clearCooldownTimer();
  if (durationMs <= 0) {
    hud.setCooldown('');
    return;
  }

  cooldownDeadline = performance.now() + durationMs;
  const tick = (): void => {
    const remainingMs = cooldownDeadline - performance.now();
    if (remainingMs <= 0) {
      clearCooldownTimer();
      hud.setCooldown('');
      return;
    }
    hud.setCooldown(`Cooldown ${(remainingMs / 1000).toFixed(1)}s`, isError);
  };

  tick();
  cooldownTimer = window.setInterval(tick, 100);
}

function applyChunksLoaded(chunks: ChunkPayload[]): void {
  const bounds = renderer.visibleBounds;
  for (const chunk of chunks) {
    const bytes = decodeBase64Chunk(chunk.data);
    cache.setChunk(chunk.cx, chunk.cy, chunk.ver, bytes, bounds);
    const preserved = pendingPixels.reconcileChunk(chunk.cx, chunk.cy, chunk.ver);
    for (const entry of preserved) {
      cache.setPixel(entry.x, entry.y, entry.color, bounds);
    }
  }
  showNotice('');
  renderer.requestRedraw();
}

function applyLivePixel(event: SsePixelEvent): void {
  const currentVer = cache.getVersion(event.cx, event.cy);
  if (!shouldApplyPixelEvent(event.ver, currentVer)) {
    return;
  }

  cache.setPixel(event.x, event.y, event.color, renderer.visibleBounds, event.ver);
  pendingPixels.onSsePixel(event.x, event.y, event.ver);
  renderer.requestRedraw();
}

const network = createNetworkSync({
  getKnownVersions: (bounds) => cache.getKnownVersions(bounds),
  onConnectionStateChange: (state) => {
    hud.setConnectionState(state);
  },
  onChunksLoaded: (chunks) => {
    applyChunksLoaded(chunks);
  },
  onPixel: applyLivePixel,
  onSyncError: (message) => {
    showNotice(`Load failed: ${message}`);
  },
});

async function paintPixel(x: number, y: number, color: number): Promise<void> {
  if (cooldownDeadline > performance.now()) {
    return;
  }

  const prevColor = cache.getPixelColor(x, y);
  if (prevColor === color) {
    return;
  }

  const { cx, cy } = pixelToChunk(x, y);
  const baseVer = cache.getVersion(cx, cy);
  const pending = pendingPixels.record(x, y, cx, cy, prevColor, color, baseVer);

  cache.setPixel(x, y, color, renderer.visibleBounds);
  renderer.requestRedraw();

  try {
    const result = await postPixel(x, y, color);
    pendingPixels.confirm(x, y, pending.seq);
    if (result.cooldownMs > 0) {
      showCooldownCountdown(result.cooldownMs, false);
    }
  } catch (err: unknown) {
    const reverted = pendingPixels.rollback(x, y, pending.seq);
    if (reverted) {
      cache.setPixel(reverted.x, reverted.y, reverted.prevColor, renderer.visibleBounds);
      renderer.requestRedraw();
    }

    if (err instanceof ApiError && err.status === 429 && err.retryAfterMs !== null) {
      showCooldownCountdown(err.retryAfterMs, true);
    } else {
      showNotice(`Paint failed: ${getErrorMessage(err)}`);
    }
  }
}

function updateHoveredFromClient(clientX: number, clientY: number): void {
  const next = renderer.screenToWorld(clientX, clientY);
  if (
    (hoveredPixel === null && next === null) ||
    (hoveredPixel !== null &&
      next !== null &&
      hoveredPixel.x === next.x &&
      hoveredPixel.y === next.y)
  ) {
    return;
  }
  hoveredPixel = next;
  renderer.setHoveredPixel(next);
  if (next) {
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
  if (delta > MAX_WHEEL_DELTA) {
    return MAX_WHEEL_DELTA;
  }
  if (delta < -MAX_WHEEL_DELTA) {
    return -MAX_WHEEL_DELTA;
  }
  return delta;
}

canvas.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) {
    return;
  }
  dragState = {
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
  if (dragState && dragState.pointerId === event.pointerId) {
    if (!dragState.moved) {
      const distance = Math.hypot(
        event.clientX - dragState.startX,
        event.clientY - dragState.startY,
      );
      if (distance > DRAG_THRESHOLD_PX) {
        dragState.moved = true;
        canvas.classList.add('is-dragging');
        hoveredPixel = null;
        renderer.setHoveredPixel(null);
      }
    }

    if (dragState.moved) {
      const dx = event.clientX - dragState.lastX;
      const dy = event.clientY - dragState.lastY;
      dragState.lastX = event.clientX;
      dragState.lastY = event.clientY;
      if (renderer.panBy(dx, dy)) {
        hud.setJumpInputs(renderer.camera.x, renderer.camera.y);
        scheduleHashReplace();
        network.scheduleViewportSync(renderer.visibleBounds);
      }
      return;
    }
  }

  updateHoveredFromClient(event.clientX, event.clientY);
});

function endDrag(event: PointerEvent, allowPaint: boolean): void {
  if (!dragState || dragState.pointerId !== event.pointerId) {
    return;
  }
  const wasDragged = dragState.moved;
  dragState = null;
  canvas.classList.remove('is-dragging');
  if (canvas.hasPointerCapture(event.pointerId)) {
    canvas.releasePointerCapture(event.pointerId);
  }

  if (allowPaint && !wasDragged) {
    const target = renderer.screenToWorld(event.clientX, event.clientY);
    if (target) {
      hoveredPixel = target;
      renderer.setHoveredPixel(target);
      hud.setCoords(target.x, target.y);
      void paintPixel(target.x, target.y, selectedColor);
    }
    return;
  }

  if (allowPaint) {
    updateHoveredFromClient(event.clientX, event.clientY);
  }
}

canvas.addEventListener('pointerup', (event) => {
  endDrag(event, true);
});

canvas.addEventListener('pointercancel', (event) => {
  endDrag(event, false);
});

canvas.addEventListener('pointerleave', () => {
  if (dragState?.moved) {
    return;
  }
  if (hoveredPixel !== null) {
    hoveredPixel = null;
    renderer.setHoveredPixel(null);
  }
});

canvas.addEventListener(
  'wheel',
  (event) => {
    event.preventDefault();
    const delta = normalizeWheelDelta(event);
    const factor = Math.exp(-delta * WHEEL_ZOOM_SENSITIVITY);
    if (renderer.zoomAt(event.clientX, event.clientY, factor)) {
      hud.setZoom(renderer.camera.zoom);
      hud.setJumpInputs(renderer.camera.x, renderer.camera.y);
      updateHoveredFromClient(event.clientX, event.clientY);
      scheduleHashReplace();
      network.scheduleViewportSync(renderer.visibleBounds);
    }
  },
  { passive: false },
);

window.addEventListener('resize', () => {
  if (renderer.resize()) {
    hud.setZoom(renderer.camera.zoom);
    scheduleHashReplace();
    network.scheduleViewportSync(renderer.visibleBounds);
  }
});

function applyLocationHash(): void {
  const parsed = parseCameraHash(window.location.hash, renderer.minZoom);
  if (!parsed) {
    return;
  }
  clearHashSyncTimer();
  if (renderer.setCamera(parsed.x, parsed.y, parsed.zoom)) {
    hud.setCoords(parsed.x, parsed.y);
    hud.setZoom(renderer.camera.zoom);
    hud.setJumpInputs(parsed.x, parsed.y);
    network.syncViewportNow(renderer.visibleBounds);
  }
}

window.addEventListener('hashchange', applyLocationHash);
window.addEventListener('popstate', applyLocationHash);

window.addEventListener('beforeunload', () => {
  clearCooldownTimer();
  clearHashSyncTimer();
  clearNoticeTimer();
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
