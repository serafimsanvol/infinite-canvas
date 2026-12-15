import {
  chunkId,
  decodeBase64Chunk,
  getPixelColor,
  pixelToChunk,
  setPixelColor,
  type KnownChunkVersions,
  type SsePixelEvent,
} from '@infinite-canvas/shared';
import { ApiError, fetchChunks, openPixelStream, postPixel } from './api.ts';
import { getOrCreateChunk } from './chunks.ts';
import { DEFAULT_COLOR } from './constants.ts';
import { createRenderer, type WorldPoint } from './renderer.ts';
import { initToolbar } from './ui.ts';

const canvas = document.getElementById('canvas');
const paletteEl = document.getElementById('palette');
const coordsEl = document.getElementById('coords');
const statusEl = document.getElementById('status');

if (
  !(canvas instanceof HTMLCanvasElement) ||
  !(paletteEl instanceof HTMLElement) ||
  !(coordsEl instanceof HTMLElement) ||
  !(statusEl instanceof HTMLElement)
) {
  throw new Error('Missing required canvas UI elements');
}

const renderer = createRenderer(canvas);

const chunks = new Map<string, Uint8Array>();
const chunkVersions = new Map<string, number>();
const pendingWrites = new Map<string, number>();

let selectedColor = DEFAULT_COLOR;
let hoveredPixel: WorldPoint | null = null;
let writeSeq = 0;
let cooldownTimer: number | null = null;

const toolbar = initToolbar({
  paletteEl,
  coordsEl,
  statusEl,
  initialColor: selectedColor,
  onSelectColor: (color) => {
    selectedColor = color;
  },
});

function redraw(): void {
  renderer.render(chunks, hoveredPixel);
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown error';
}

function clearCooldownTimer(): void {
  if (cooldownTimer !== null) {
    window.clearInterval(cooldownTimer);
    cooldownTimer = null;
  }
}

function showCooldownCountdown(durationMs: number, isError: boolean): void {
  clearCooldownTimer();
  if (durationMs <= 0) {
    return;
  }

  const deadline = performance.now() + durationMs;
  const tick = (): void => {
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) {
      clearCooldownTimer();
      toolbar.setStatus('');
      return;
    }
    toolbar.setStatus(`Cooldown: ${(remainingMs / 1000).toFixed(1)}s`, isError);
  };

  tick();
  cooldownTimer = window.setInterval(tick, 100);
}

function buildKnownVersions(): KnownChunkVersions {
  const known: KnownChunkVersions = {};
  for (const [key, ver] of chunkVersions) {
    known[key] = ver;
  }
  return known;
}

async function loadChunks(): Promise<void> {
  if (chunkVersions.size === 0) {
    toolbar.setStatus('Loading...');
  }
  try {
    const payloadChunks = await fetchChunks(renderer.visibleBounds, buildKnownVersions());
    for (const chunk of payloadChunks) {
      const key = chunkId(chunk.cx, chunk.cy);
      chunks.set(key, decodeBase64Chunk(chunk.data));
      chunkVersions.set(key, chunk.ver);
    }
    if (cooldownTimer === null) {
      toolbar.setStatus('');
    }
    redraw();
  } catch (err: unknown) {
    toolbar.setStatus(`Load failed: ${getErrorMessage(err)}`, true);
  }
}

function applyLivePixel(event: SsePixelEvent): void {
  const key = chunkId(event.cx, event.cy);
  const currentVer = chunkVersions.get(key) ?? 0;
  if (event.ver <= currentVer) {
    return;
  }

  const { lx, ly } = pixelToChunk(event.x, event.y);
  const buf = getOrCreateChunk(chunks, event.cx, event.cy);
  setPixelColor(buf, lx, ly, event.color);
  chunkVersions.set(key, event.ver);
  pendingWrites.delete(`${event.x},${event.y}`);
  redraw();
}

async function paintPixel(x: number, y: number, color: number): Promise<void> {
  const { cx, cy, lx, ly } = pixelToChunk(x, y);
  const buf = getOrCreateChunk(chunks, cx, cy);
  const prevColor = getPixelColor(buf, lx, ly);
  const pixelId = `${x},${y}`;
  const seq = ++writeSeq;
  pendingWrites.set(pixelId, seq);

  setPixelColor(buf, lx, ly, color);
  redraw();

  try {
    const result = await postPixel(x, y, color);
    if (result.cooldownMs > 0) {
      showCooldownCountdown(result.cooldownMs, false);
    }
  } catch (err: unknown) {
    if (pendingWrites.get(pixelId) === seq) {
      setPixelColor(buf, lx, ly, prevColor);
      redraw();
    }
    if (err instanceof ApiError && err.status === 429 && err.retryAfterMs !== null) {
      showCooldownCountdown(err.retryAfterMs, true);
    } else {
      toolbar.setStatus(`Paint failed: ${getErrorMessage(err)}`, true);
    }
  } finally {
    if (pendingWrites.get(pixelId) === seq) {
      pendingWrites.delete(pixelId);
    }
  }
}

canvas.addEventListener('pointermove', (event) => {
  const next = renderer.screenToWorld(event.clientX, event.clientY);
  if (hoveredPixel && hoveredPixel.x === next.x && hoveredPixel.y === next.y) {
    return;
  }
  hoveredPixel = next;
  toolbar.setCoords(next.x, next.y);
  redraw();
});

canvas.addEventListener('pointerleave', () => {
  if (!hoveredPixel) {
    return;
  }
  hoveredPixel = null;
  redraw();
});

canvas.addEventListener('click', (event) => {
  const { x, y } = renderer.screenToWorld(event.clientX, event.clientY);
  void paintPixel(x, y, selectedColor);
});

const stream = openPixelStream(renderer.visibleBounds, {
  onInit: () => {
    void loadChunks();
  },
  onPixel: applyLivePixel,
  onError: () => {
    if (cooldownTimer === null) {
      toolbar.setStatus('Reconnecting...', true);
    }
  },
});

window.addEventListener('beforeunload', () => {
  clearCooldownTimer();
  stream.close();
});

redraw();
