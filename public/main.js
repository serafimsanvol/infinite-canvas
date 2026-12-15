import { fetchChunks, postPixel } from './api.js';
import {
  chunkKey,
  decodeBase64Chunk,
  getOrCreateChunk,
  getPixelColor,
  pixelToChunk,
  setPixelColor,
} from './chunks.js';
import { DEFAULT_COLOR } from './constants.js';
import { createRenderer } from './renderer.js';
import { initToolbar } from './ui.js';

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

/** @type {Map<string, Uint8Array>} */
const chunks = new Map();
/** @type {Map<string, number>} */
const pendingWrites = new Map();

let selectedColor = DEFAULT_COLOR;
/** @type {{ x: number; y: number } | null} */
let hoveredPixel = null;
let writeSeq = 0;

const toolbar = initToolbar({
  paletteEl,
  coordsEl,
  statusEl,
  initialColor: selectedColor,
  onSelectColor: (color) => {
    selectedColor = color;
  },
});

function redraw() {
  renderer.render(chunks, hoveredPixel);
}

function getErrorMessage(err) {
  return err instanceof Error ? err.message : 'unknown error';
}

async function loadChunks() {
  toolbar.setStatus('Loading...');
  try {
    const payloadChunks = await fetchChunks(renderer.visibleBounds);
    for (const chunk of payloadChunks) {
      chunks.set(chunkKey(chunk.cx, chunk.cy), decodeBase64Chunk(chunk.data));
    }
    toolbar.setStatus('');
    redraw();
  } catch (err) {
    toolbar.setStatus(`Load failed: ${getErrorMessage(err)}`, true);
  }
}

async function paintPixel(x, y, color) {
  const { cx, cy, lx, ly } = pixelToChunk(x, y);
  const buf = getOrCreateChunk(chunks, cx, cy);
  const prevColor = getPixelColor(buf, lx, ly);
  const pixelId = `${x},${y}`;
  const seq = ++writeSeq;
  pendingWrites.set(pixelId, seq);

  setPixelColor(buf, lx, ly, color);
  toolbar.setStatus('');
  redraw();

  try {
    await postPixel(x, y, color);
  } catch (err) {
    if (pendingWrites.get(pixelId) === seq) {
      setPixelColor(buf, lx, ly, prevColor);
      redraw();
    }
    toolbar.setStatus(`Paint failed: ${getErrorMessage(err)}`, true);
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

redraw();
void loadChunks();
