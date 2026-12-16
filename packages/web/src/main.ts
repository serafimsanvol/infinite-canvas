import {
  decodeBase64Chunk,
  pixelToChunk,
  type ChunkPayload,
  type SsePixelEvent,
} from '@infinite-canvas/shared';
import { ApiError, postPixel } from './api.ts';
import { createChunkCache } from './cache.ts';
import { bindCanvasInput } from './input.ts';
import { createNetworkSync } from './network.ts';
import { createPendingPixelTracker } from './optimistic.ts';
import { computeMinZoom, createRenderer } from './renderer.ts';
import { formatCameraHash, initHud, parseCameraHash, requireEl } from './ui.ts';

const DEFAULT_COLOR = 3; // #222222 (black)
const HASH_SYNC_DEBOUNCE_MS = 200;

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
let paintInFlight = false;
let hasSyncError = false;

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

function syncHudCamera(): void {
  const { x, y, zoom } = renderer.camera;
  hud.setZoom(zoom);
  hud.setJumpInputs(x, y);
}

function onCameraMoved(): void {
  syncHudCamera();
  clearHashSyncTimer();
  hashSyncTimer = window.setTimeout(() => {
    hashSyncTimer = null;
    writeHash('replace');
  }, HASH_SYNC_DEBOUNCE_MS);
  network.scheduleViewportSync(renderer.visibleBounds);
}

function commitCameraJump(pushHistory: boolean): void {
  const { x, y } = renderer.camera;
  syncHudCamera();
  clearHashSyncTimer();
  hud.setCoords(Math.round(x), Math.round(y));
  if (pushHistory) {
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
    commitCameraJump(true);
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
  if (hasSyncError) {
    hasSyncError = false;
    hud.showNotice('');
  }
  renderer.requestRedraw();
}

function applyLivePixel(event: SsePixelEvent): void {
  if (event.ver <= cache.getVersion(event.cx, event.cy)) {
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
  onSyncError: (message) => {
    hasSyncError = true;
    hud.showNotice(`Load failed: ${message}`);
  },
});

async function paintPixel(x: number, y: number, color: number): Promise<void> {
  if (paintInFlight || hud.isCoolingDown()) {
    return;
  }
  const prevColor = cache.getPixelColor(x, y);
  if (prevColor === color) {
    return;
  }

  paintInFlight = true;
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
      hasSyncError = false;
      const msg = err instanceof Error ? err.message : 'unknown error';
      hud.showNotice(`Paint failed: ${msg}`);
    }
  } finally {
    paintInFlight = false;
  }
}

bindCanvasInput(canvas, renderer, {
  onHover: (pixel) => hud.setCoords(pixel.x, pixel.y),
  onCameraMoved,
  onClickPixel: (pixel) => {
    void paintPixel(pixel.x, pixel.y, selectedColor);
  },
});

window.addEventListener('resize', () => {
  if (renderer.resize()) {
    onCameraMoved();
  }
});

function applyLocationHash(): void {
  const parsed = parseCameraHash(window.location.hash, renderer.minZoom);
  if (parsed && renderer.setCamera(parsed.x, parsed.y, parsed.zoom)) {
    commitCameraJump(false);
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
syncHudCamera();
if (!initialCamera) {
  writeHash('replace');
}

network.start(renderer.visibleBounds);
renderer.requestRedraw();
