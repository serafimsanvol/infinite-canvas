import { randomInt, randomUUID } from 'node:crypto';
import { chunkId, type ViewportBounds } from '@infinite-canvas/shared';
import {
  SSE_BATCH_MS,
  SSE_KEEPALIVE_MS,
  SSE_KEEPALIVE_SLOTS,
  SSE_MAX_BUFFER_BYTES,
  SSE_RETRY_MAX_MS,
  SSE_RETRY_MIN_MS,
} from '../constants.ts';
import {
  nowEpochMicros,
  recordBroadcastLatencyMs,
  recordSseClientConnected,
  recordSseClientDisconnected,
  recordSseSlowConsumerEvicted,
} from '../otel.ts';
import type { PixelBroadcast } from '../redis/pubsub.ts';

export interface SseResponse {
  readonly writableEnded: boolean;
  readonly destroyed: boolean;
  readonly writableLength?: number;
  setHeader(name: string, value: string): unknown;
  flushHeaders(): void;
  write(chunk: string): boolean;
  end(): unknown;
  destroy?(): unknown;
  on(event: 'close', listener: () => void): unknown;
}

interface SseClient {
  id: string;
  playerId: string;
  res: SseResponse;
  chunks: Set<string>;
  keepaliveSlot: number;
}

interface ChunkBatch {
  lines: string[];
  oldestPlacedAtUs: number | null;
}

export interface SseHubOptions {
  keepaliveMs?: number;
  batchMs?: number;
  maxBufferBytes?: number;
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

function formatBatchFrame(lines: readonly string[]): string {
  if (lines.length === 1) {
    return `data: ${lines[0]}\n\n`;
  }
  return `data: ${lines.join('\ndata: ')}\n\n`;
}

export function createSseHub(options?: SseHubOptions): SseHub {
  const keepaliveMs = options?.keepaliveMs ?? SSE_KEEPALIVE_MS;
  const batchMs = options?.batchMs ?? SSE_BATCH_MS;
  const maxBufferBytes = options?.maxBufferBytes ?? SSE_MAX_BUFFER_BYTES;

  const keepaliveSlotCount = keepaliveMs >= 1_000 ? SSE_KEEPALIVE_SLOTS : 1;
  const keepaliveTickMs =
    keepaliveMs > 0 ? Math.max(1, Math.floor(keepaliveMs / keepaliveSlotCount)) : 0;

  const clients = new Map<string, SseClient>();
  const chunkSubscribers = new Map<string, Set<SseClient>>();
  const keepaliveSlots: Array<Set<SseClient>> = Array.from(
    { length: keepaliveSlotCount },
    () => new Set<SseClient>(),
  );
  const pendingBatches = new Map<string, ChunkBatch>();

  let keepaliveTimer: NodeJS.Timeout | null = null;
  let batchTimer: NodeJS.Timeout | null = null;
  let nextKeepaliveSlot = 0;
  let currentKeepaliveSlot = 0;

  const isBackpressured = (res: SseResponse): boolean =>
    maxBufferBytes > 0 &&
    typeof res.writableLength === 'number' &&
    res.writableLength > maxBufferBytes;

  const stopKeepaliveIfIdle = (): void => {
    if (clients.size === 0 && keepaliveTimer !== null) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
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
    keepaliveSlots[client.keepaliveSlot]?.delete(client);
    recordSseClientDisconnected();
    setClientChunks(client, new Set());
    stopKeepaliveIfIdle();
  };

  const evictSlowConsumer = (client: SseClient): void => {
    removeClient(client.id);
    recordSseSlowConsumerEvicted();
    if (typeof client.res.destroy === 'function') {
      client.res.destroy();
    } else if (isWritable(client.res)) {
      client.res.end();
    }
  };

  const writeToClient = (client: SseClient, frame: string): boolean => {
    if (!isWritable(client.res)) {
      removeClient(client.id);
      return false;
    }
    if (isBackpressured(client.res)) {
      evictSlowConsumer(client);
      return false;
    }

    client.res.write(frame);

    if (isBackpressured(client.res)) {
      evictSlowConsumer(client);
      return false;
    }
    return true;
  };

  const ensureKeepaliveRunning = (): void => {
    if (keepaliveTimer !== null || keepaliveTickMs <= 0) {
      return;
    }
    keepaliveTimer = setInterval(() => {
      const slot = keepaliveSlots[currentKeepaliveSlot];
      currentKeepaliveSlot = (currentKeepaliveSlot + 1) % keepaliveSlotCount;
      if (!slot || slot.size === 0) {
        return;
      }
      for (const client of slot) {
        writeToClient(client, ': keepalive\n\n');
      }
    }, keepaliveTickMs);
    keepaliveTimer.unref();
  };

  const deliverChunkFrame = (
    chunkIdKey: string,
    frame: string,
    placedAtUs: number | null,
  ): void => {
    const subscribers = chunkSubscribers.get(chunkIdKey);
    if (!subscribers || subscribers.size === 0) {
      return;
    }

    let delivered = 0;
    for (const client of subscribers) {
      if (writeToClient(client, frame)) {
        delivered++;
      }
    }

    if (delivered > 0 && placedAtUs !== null) {
      const latencyMs = Math.max(0, (nowEpochMicros() - placedAtUs) / 1_000);
      recordBroadcastLatencyMs(latencyMs);
    }
  };

  const flushBatches = (): void => {
    batchTimer = null;
    if (pendingBatches.size === 0) {
      return;
    }

    const entries = [...pendingBatches];
    pendingBatches.clear();

    for (const [id, batch] of entries) {
      deliverChunkFrame(id, formatBatchFrame(batch.lines), batch.oldestPlacedAtUs);
    }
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
      const keepaliveSlot = nextKeepaliveSlot % keepaliveSlotCount;
      nextKeepaliveSlot = (nextKeepaliveSlot + 1) % keepaliveSlotCount;

      const client: SseClient = {
        id: clientId,
        playerId,
        res,
        chunks: new Set(),
        keepaliveSlot,
      };

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      clients.set(clientId, client);
      keepaliveSlots[keepaliveSlot]?.add(client);
      recordSseClientConnected();
      setClientChunks(client, boundsToChunkIds(bounds));
      ensureKeepaliveRunning();

      res.on('close', () => {
        removeClient(clientId);
      });

      const initPayload = JSON.stringify({ clientId, cooldownMs });
      writeToClient(client, `event: init\ndata: ${initPayload}\n\n`);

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

      if (batchMs <= 0) {
        deliverChunkFrame(event.chunkId, `data: ${event.sseData}\n\n`, event.placedAtUs);
        return;
      }

      let batch = pendingBatches.get(event.chunkId);
      if (!batch) {
        batch = { lines: [], oldestPlacedAtUs: event.placedAtUs };
        pendingBatches.set(event.chunkId, batch);
      } else if (
        event.placedAtUs !== null &&
        (batch.oldestPlacedAtUs === null || event.placedAtUs < batch.oldestPlacedAtUs)
      ) {
        batch.oldestPlacedAtUs = event.placedAtUs;
      }
      batch.lines.push(event.sseData);

      if (batchTimer === null) {
        batchTimer = setTimeout(flushBatches, batchMs);
        batchTimer.unref();
      }
    },

    closeAll(): void {
      if (keepaliveTimer !== null) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (batchTimer !== null) {
        clearTimeout(batchTimer);
        batchTimer = null;
      }
      pendingBatches.clear();

      const activeClients = [...clients.values()];
      clients.clear();
      chunkSubscribers.clear();
      for (const slot of keepaliveSlots) {
        slot.clear();
      }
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
