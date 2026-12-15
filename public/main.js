// Classic r/place 2017 16-color palette; index 0 is the default untouched background.
const PALETTE = [
  '#FFFFFF',
  '#E4E4E4',
  '#888888',
  '#222222',
  '#FFA7D1',
  '#E50000',
  '#E59500',
  '#A06A42',
  '#E5D900',
  '#94E044',
  '#02BE01',
  '#00D3DD',
  '#0083C7',
  '#0000EA',
  '#CF6EE4',
  '#820080',
];

const CHUNK_SIZE = 128;
const CHUNK_BYTE_LENGTH = (CHUNK_SIZE * CHUNK_SIZE) / 2;
const ZOOM = 10;
const DEFAULT_COLOR = 3; // #222222 (black)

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

/** @type {Map<string, Uint8Array>} */
const chunks = new Map();
/** @type {Map<string, number>} */
const pendingWrites = new Map();

let selectedColor = DEFAULT_COLOR;
/** @type {{ x: number; y: number } | null} */
let hoveredPixel = null;
let writeSeq = 0;

function chunkKey(cx, cy) {
  return `${cx}:${cy}`;
}

function pixelToChunk(x, y) {
  const cx = Math.floor(x / CHUNK_SIZE) || 0;
  const cy = Math.floor(y / CHUNK_SIZE) || 0;
  return {
    cx,
    cy,
    lx: x - cx * CHUNK_SIZE,
    ly: y - cy * CHUNK_SIZE,
  };
}

function getPixelColor(buf, lx, ly) {
  const bitIndex = ly * CHUNK_SIZE + lx;
  const byte = buf[bitIndex >> 1];
  if (byte === undefined) {
    return 0;
  }
  return (bitIndex & 1) === 0 ? (byte >> 4) & 0x0f : byte & 0x0f;
}

function setPixelColor(buf, lx, ly, color) {
  const bitIndex = ly * CHUNK_SIZE + lx;
  const byteIndex = bitIndex >> 1;
  const current = buf[byteIndex] ?? 0;
  const masked = color & 0x0f;
  buf[byteIndex] =
    (bitIndex & 1) === 0 ? (current & 0x0f) | (masked << 4) : (current & 0xf0) | masked;
}

function decodeBase64Chunk(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(CHUNK_BYTE_LENGTH);
  const length = Math.min(binary.length, CHUNK_BYTE_LENGTH);
  for (let i = 0; i < length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function screenToWorld(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: Math.floor((clientX - rect.left - originX) / ZOOM),
    y: Math.floor((clientY - rect.top - originY) / ZOOM),
  };
}

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.classList.toggle('status--error', isError);
}

function render() {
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

function buildPalette() {
  const buttons = [];

  for (let i = 0; i < PALETTE.length; i++) {
    const hex = PALETTE[i];
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'swatch';
    button.role = 'radio';
    button.style.backgroundColor = hex;
    button.setAttribute('aria-label', `Color ${i} (${hex})`);
    button.setAttribute('aria-checked', String(i === selectedColor));
    button.addEventListener('click', () => {
      selectedColor = i;
      for (let j = 0; j < buttons.length; j++) {
        buttons[j].setAttribute('aria-checked', String(j === selectedColor));
      }
    });
    buttons.push(button);
    paletteEl.append(button);
  }
}

async function readErrorMessage(res) {
  try {
    const body = await res.json();
    if (body && typeof body === 'object' && typeof body.error === 'string') {
      return body.error;
    }
  } catch {
    // Fall back to HTTP status text when response body is not JSON.
  }
  return `HTTP ${res.status}`;
}

async function loadChunks() {
  setStatus('Loading...');
  try {
    const res = await fetch('/api/chunks', {
      method: 'QUERY',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(visibleBounds),
    });

    if (!res.ok) {
      setStatus(`Load failed: ${await readErrorMessage(res)}`, true);
      return;
    }

    const body = await res.json();
    if (Array.isArray(body.chunks)) {
      for (const chunk of body.chunks) {
        chunks.set(chunkKey(chunk.cx, chunk.cy), decodeBase64Chunk(chunk.data));
      }
    }

    setStatus('');
    render();
  } catch {
    setStatus('Load failed: network error', true);
  }
}

async function paintPixel(x, y, color) {
  const { cx, cy, lx, ly } = pixelToChunk(x, y);
  const key = chunkKey(cx, cy);
  let buf = chunks.get(key);
  if (!buf) {
    buf = new Uint8Array(CHUNK_BYTE_LENGTH);
    chunks.set(key, buf);
  }

  const prevColor = getPixelColor(buf, lx, ly);
  const pixelId = `${x},${y}`;
  const seq = ++writeSeq;
  pendingWrites.set(pixelId, seq);

  setPixelColor(buf, lx, ly, color);
  setStatus('');
  render();

  try {
    const res = await fetch('/api/pixels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x, y, color }),
    });

    if (!res.ok) {
      if (pendingWrites.get(pixelId) === seq) {
        setPixelColor(buf, lx, ly, prevColor);
        render();
      }
      setStatus(`Paint failed: ${await readErrorMessage(res)}`, true);
    }
  } catch {
    if (pendingWrites.get(pixelId) === seq) {
      setPixelColor(buf, lx, ly, prevColor);
      render();
    }
    setStatus('Paint failed: network error', true);
  } finally {
    if (pendingWrites.get(pixelId) === seq) {
      pendingWrites.delete(pixelId);
    }
  }
}

canvas.addEventListener('pointermove', (event) => {
  const next = screenToWorld(event.clientX, event.clientY);
  if (hoveredPixel && hoveredPixel.x === next.x && hoveredPixel.y === next.y) {
    return;
  }
  hoveredPixel = next;
  coordsEl.textContent = `(${next.x}, ${next.y})`;
  render();
});

canvas.addEventListener('pointerleave', () => {
  if (!hoveredPixel) {
    return;
  }
  hoveredPixel = null;
  render();
});

canvas.addEventListener('click', (event) => {
  const { x, y } = screenToWorld(event.clientX, event.clientY);
  void paintPixel(x, y, selectedColor);
});

buildPalette();
render();
void loadChunks();
