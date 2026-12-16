import { randomInt, randomUUID } from 'node:crypto';
import { chunkId, type ViewportBounds } from '@infinite-canvas/shared';
import { SSE_KEEPALIVE_MS, SSE_RETRY_MAX_MS, SSE_RETRY_MIN_MS } from '../constants.ts';
import {
  nowEpochMicros,
  recordBroadcastLatencyMs,
  recordSseClientConnected,
  recordSseClientDisconnected,
} from '../otel.ts';
import type { PixelBroadcast } from '../redis/pubsub.ts';

export interface SseResponse {
  readonly writableEnded: boolean;
  readonly destroyed: boolean;
  setHeader(name: string, value: string): unknown;
  flushHeaders(): void;
  write(chunk: string): boolean;
  end(): unknown;
  on(event: 'close', listener: () => void): unknown;
}

interface SseClient {
  id: string;
  playerId: string;
  res: SseResponse;
  chunks: Set<string>;
}

export interface SseHubOptions {
  keepaliveMs?: number;
}

export interface SseHub {
  connect(res: SseResponse, playerId: string, bounds: ViewportBounds, cooldownMs: number): string;
  updateViewport(clientId: string, playerId: string, bounds: ViewportBounds): boolean;
  broadcast(event: PixelBroadcast): void;
  closeAll(): void;
  readonly clientCount: number;
}

function boundsToChunkIds(bounds: ViewportBounds): Set<string> {
  const ids = new Set<string>();
  for (let cy = bounds.minCy; cy <= bounds.maxCy; cy++) {
    for (let cx = bounds.minCx; cx <= bounds.maxCx; cx++) {
      ids.add(chunkId(cx, cy));
    }
  }
  return ids;
}

function isWritable(res: SseResponse): boolean {
  return !res.writableEnded && !res.destroyed;
}

export function createSseHub(options?: SseHubOptions): SseHub {
  const keepaliveMs = options?.keepaliveMs ?? SSE_KEEPALIVE_MS;
  const clients = new Map<string, SseClient>();
  const chunkSubscribers = new Map<string, Set<SseClient>>();
  let keepaliveTimer: NodeJS.Timeout | null = null;

  const stopKeepaliveIfIdle = (): void => {
    if (clients.size === 0 && keepaliveTimer !== null) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  };

  const ensureKeepaliveRunning = (): void => {
    if (keepaliveTimer !== null || keepaliveMs <= 0) {
      return;
    }
    keepaliveTimer = setInterval(() => {
      for (const client of clients.values()) {
        if (isWritable(client.res)) {
          client.res.write(': keepalive\n\n');
        }
      }
    }, keepaliveMs);
    keepaliveTimer.unref();
  };

  const setClientChunks = (client: SseClient, nextChunks: Set<string>): void => {
    for (const prevId of client.chunks) {
      if (!nextChunks.has(prevId)) {
        const subs = chunkSubscribers.get(prevId);
        if (subs) {
          subs.delete(client);
          if (subs.size === 0) {
            chunkSubscribers.delete(prevId);
          }
        }
      }
    }

    for (const nextId of nextChunks) {
      if (!client.chunks.has(nextId)) {
        let subs = chunkSubscribers.get(nextId);
        if (!subs) {
          subs = new Set();
          chunkSubscribers.set(nextId, subs);
        }
        subs.add(client);
      }
    }

    client.chunks = nextChunks;
  };

  const removeClient = (clientId: string): void => {
    const client = clients.get(clientId);
    if (!client) {
      return;
    }

    clients.delete(clientId);
    recordSseClientDisconnected();
    setClientChunks(client, new Set());
    stopKeepaliveIfIdle();
  };

  return {
    get clientCount(): number {
      return clients.size;
    },

    connect(
      res: SseResponse,
      playerId: string,
      bounds: ViewportBounds,
      cooldownMs: number,
    ): string {
      const clientId = randomUUID();
      const client: SseClient = {
        id: clientId,
        playerId,
        res,
        chunks: new Set(),
      };

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      clients.set(clientId, client);
      recordSseClientConnected();
      setClientChunks(client, boundsToChunkIds(bounds));
      ensureKeepaliveRunning();

      res.on('close', () => {
        removeClient(clientId);
      });

      const initPayload = JSON.stringify({ clientId, cooldownMs });
      if (isWritable(res)) {
        res.write(`event: init\ndata: ${initPayload}\n\n`);
      }

      return clientId;
    },

    updateViewport(clientId: string, playerId: string, bounds: ViewportBounds): boolean {
      const client = clients.get(clientId);
      if (!client || client.playerId !== playerId) {
        return false;
      }

      setClientChunks(client, boundsToChunkIds(bounds));
      return true;
    },

    broadcast(event: PixelBroadcast): void {
      const subscribers = chunkSubscribers.get(event.chunkId);
      if (!subscribers || subscribers.size === 0) {
        return;
      }

      const frame = `data: ${event.sseData}\n\n`;
      let delivered = 0;
      for (const client of subscribers) {
        if (isWritable(client.res)) {
          client.res.write(frame);
          delivered++;
        }
      }

      if (delivered > 0 && event.placedAtUs !== null) {
        const latencyMs = Math.max(0, (nowEpochMicros() - event.placedAtUs) / 1_000);
        recordBroadcastLatencyMs(latencyMs);
      }
    },

    closeAll(): void {
      if (keepaliveTimer !== null) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }

      const activeClients = [...clients.values()];
      clients.clear();
      chunkSubscribers.clear();
      recordSseClientDisconnected(activeClients.length);

      for (const client of activeClients) {
        if (isWritable(client.res)) {
          const retryMs = randomInt(SSE_RETRY_MIN_MS, SSE_RETRY_MAX_MS + 1);
          client.res.write(`retry: ${retryMs}\n\n`);
          client.res.end();
        }
      }
    },
  };
}
