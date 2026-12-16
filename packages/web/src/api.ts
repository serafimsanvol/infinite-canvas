import {
  apiErrorResponseSchema,
  chunksResponseSchema,
  parseSsePixelMessage,
  pixelWriteResponseSchema,
  sseInitEventSchema,
  type ChunkPayload,
  type KnownChunkVersions,
  type PixelWriteResponse,
  type SseInitEvent,
  type SsePixelEvent,
  type ViewportBounds,
} from '@infinite-canvas/shared';

export class ApiError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;

  constructor(message: string, status: number, retryAfterMs: number | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface PixelStreamHandlers {
  onInit?: (event: SseInitEvent) => void;
  onPixel?: (event: SsePixelEvent) => void;
  onError?: () => void;
}

async function readErrorDetails(
  res: Response,
): Promise<{ message: string; retryAfterMs: number | null }> {
  try {
    const parsed = apiErrorResponseSchema.safeParse(await res.json());
    if (parsed.success) {
      return {
        message: parsed.data.error,
        retryAfterMs: parsed.data.retryAfterMs ?? null,
      };
    }
  } catch {
    // Fall back to HTTP status text when response body is not JSON.
  }
  return { message: `HTTP ${res.status}`, retryAfterMs: null };
}

async function request(url: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err: unknown) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw new Error('network error', { cause: err });
  }

  if (!res.ok) {
    const { message, retryAfterMs } = await readErrorDetails(res);
    throw new ApiError(message, res.status, retryAfterMs);
  }

  return res;
}

async function requestJson(url: string, init: RequestInit): Promise<unknown> {
  const res = await request(url, init);
  return res.json();
}

export async function fetchChunks(
  bounds: ViewportBounds,
  known?: Readonly<KnownChunkVersions>,
  signal?: AbortSignal,
): Promise<ChunkPayload[]> {
  const payload = known && Object.keys(known).length > 0 ? { ...bounds, known } : bounds;
  const body = await requestJson('/api/chunks', {
    method: 'QUERY',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  return chunksResponseSchema.parse(body).chunks;
}

export async function updateStreamViewport(
  clientId: string,
  bounds: ViewportBounds,
  signal?: AbortSignal,
): Promise<void> {
  await request(`/api/stream/${encodeURIComponent(clientId)}/viewport`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bounds),
    signal,
  });
}

export async function postPixel(x: number, y: number, color: number): Promise<PixelWriteResponse> {
  const body = await requestJson('/api/pixels', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ x, y, color }),
  });
  return pixelWriteResponseSchema.parse(body);
}

export function openPixelStream(
  bounds: ViewportBounds,
  handlers: PixelStreamHandlers,
): EventSource {
  const params = new URLSearchParams({
    minCx: String(bounds.minCx),
    maxCx: String(bounds.maxCx),
    minCy: String(bounds.minCy),
    maxCy: String(bounds.maxCy),
  });
  const source = new EventSource(`/api/stream?${params.toString()}`);

  source.addEventListener('init', (event) => {
    if (!(event instanceof MessageEvent) || typeof event.data !== 'string') {
      return;
    }
    try {
      const parsed = sseInitEventSchema.safeParse(JSON.parse(event.data));
      if (parsed.success) {
        handlers.onInit?.(parsed.data);
      }
    } catch {
      // Ignore malformed init payload.
    }
  });

  source.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') {
      return;
    }
    const pixel = parseSsePixelMessage(event.data);
    if (pixel) {
      handlers.onPixel?.(pixel);
    }
  });

  source.addEventListener('error', () => {
    handlers.onError?.();
  });

  return source;
}
