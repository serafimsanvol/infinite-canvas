export class ApiError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   * @param {number | null} retryAfterMs
   */
  constructor(message, status, retryAfterMs = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

async function readErrorDetails(res) {
  try {
    const body = await res.json();
    if (body && typeof body === 'object') {
      const message = typeof body.error === 'string' ? body.error : `HTTP ${res.status}`;
      const retryAfterMs =
        typeof body.retryAfterMs === 'number' && Number.isFinite(body.retryAfterMs)
          ? body.retryAfterMs
          : null;
      return { message, retryAfterMs };
    }
  } catch {
    // Fall back to HTTP status text when response body is not JSON.
  }
  return { message: `HTTP ${res.status}`, retryAfterMs: null };
}

async function requestJson(url, init) {
  let res;
  try {
    res = await fetch(url, init);
  } catch {
    throw new Error('network error');
  }

  if (!res.ok) {
    const { message, retryAfterMs } = await readErrorDetails(res);
    throw new ApiError(message, res.status, retryAfterMs);
  }

  return res.json();
}

export async function fetchChunks(bounds, known) {
  const payload = known && Object.keys(known).length > 0 ? { ...bounds, known } : bounds;
  const body = await requestJson('/api/chunks', {
    method: 'QUERY',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return Array.isArray(body.chunks) ? body.chunks : [];
}

export async function postPixel(x, y, color) {
  return requestJson('/api/pixels', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ x, y, color }),
  });
}

export function openPixelStream(bounds, handlers) {
  const params = new URLSearchParams({
    minCx: String(bounds.minCx),
    maxCx: String(bounds.maxCx),
    minCy: String(bounds.minCy),
    maxCy: String(bounds.maxCy),
  });
  const source = new EventSource(`/api/stream?${params.toString()}`);

  source.addEventListener('init', (event) => {
    try {
      const data = JSON.parse(event.data);
      handlers.onInit?.(data);
    } catch {
      // Ignore malformed init payload.
    }
  });

  source.addEventListener('message', (event) => {
    const parts = String(event.data).split(',');
    if (parts.length !== 6) {
      return;
    }
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    const color = Number(parts[2]);
    const cx = Number(parts[3]);
    const cy = Number(parts[4]);
    const ver = Number(parts[5]);
    if (
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      !Number.isInteger(color) ||
      !Number.isInteger(cx) ||
      !Number.isInteger(cy) ||
      !Number.isInteger(ver)
    ) {
      return;
    }
    handlers.onPixel?.({ x, y, color, cx, cy, ver });
  });

  source.addEventListener('error', () => {
    handlers.onError?.();
  });

  return source;
}
