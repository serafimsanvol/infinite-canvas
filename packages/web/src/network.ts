import type {
  ChunkPayload,
  KnownChunkVersions,
  SsePixelEvent,
  ViewportBounds,
} from '@infinite-canvas/shared';
import { ApiError, fetchChunks, openPixelStream, updateStreamViewport } from './api.ts';

export const VIEWPORT_SYNC_DEBOUNCE_MS = 150;
const REOPEN_DELAY_MS = 1_500;

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting';

export function boundsEqual(a: ViewportBounds, b: ViewportBounds): boolean {
  return a.minCx === b.minCx && a.maxCx === b.maxCx && a.minCy === b.minCy && a.maxCy === b.maxCy;
}

export interface NetworkSyncCallbacks {
  getKnownVersions(bounds: ViewportBounds): KnownChunkVersions;
  onConnectionStateChange(state: ConnectionState): void;
  onChunksLoaded(chunks: ChunkPayload[], bounds: ViewportBounds): void;
  onPixel(event: SsePixelEvent): void;
  onSyncError?(message: string): void;
}

export interface NetworkSync {
  start(initialBounds: ViewportBounds): void;
  scheduleViewportSync(bounds: ViewportBounds): void;
  syncViewportNow(bounds: ViewportBounds): void;
  close(): void;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown error';
}

export function createNetworkSync(callbacks: NetworkSyncCallbacks): NetworkSync {
  let source: EventSource | null = null;
  let clientId: string | null = null;
  let openBounds: ViewportBounds | null = null;
  let desiredBounds: ViewportBounds | null = null;
  let subscribedBounds: ViewportBounds | null = null;
  let loadedBounds: ViewportBounds | null = null;
  let inFlight: AbortController | null = null;
  let bufferedEvents: SsePixelEvent[] = [];
  let syncEpoch = 0;
  let debounceTimer: number | null = null;
  let reopenTimer: number | null = null;
  let closed = false;

  function clearDebounce(): void {
    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  function clearReopen(): void {
    if (reopenTimer !== null) {
      window.clearTimeout(reopenTimer);
      reopenTimer = null;
    }
  }

  function abortInFlight(): void {
    if (inFlight) {
      inFlight.abort();
      inFlight = null;
    }
  }

  function isSyncedTo(bounds: ViewportBounds): boolean {
    return (
      subscribedBounds !== null &&
      loadedBounds !== null &&
      boundsEqual(bounds, subscribedBounds) &&
      boundsEqual(bounds, loadedBounds)
    );
  }

  function drainBuffer(): void {
    if (bufferedEvents.length === 0) {
      return;
    }
    const events = bufferedEvents;
    bufferedEvents = [];
    for (const event of events) {
      callbacks.onPixel(event);
    }
  }

  function reopenStream(bounds: ViewportBounds, state: ConnectionState): void {
    if (closed) {
      return;
    }
    clearDebounce();
    clearReopen();
    abortInFlight();
    if (source) {
      source.close();
      source = null;
    }

    clientId = null;
    openBounds = bounds;
    desiredBounds = bounds;
    subscribedBounds = null;
    loadedBounds = null;
    bufferedEvents = [];
    callbacks.onConnectionStateChange(state);

    source = openPixelStream(bounds, {
      onInit: (initEvent) => {
        if (closed) {
          return;
        }
        clientId = initEvent.clientId;
        subscribedBounds = openBounds;
        loadedBounds = null;
        callbacks.onConnectionStateChange('connected');
        void sync();
      },
      onPixel: (pixelEvent) => {
        if (closed) {
          return;
        }
        if (clientId === null || inFlight !== null) {
          bufferedEvents.push(pixelEvent);
          return;
        }
        callbacks.onPixel(pixelEvent);
      },
      onError: () => {
        if (closed) {
          return;
        }
        clientId = null;
        subscribedBounds = null;
        loadedBounds = null;
        clearDebounce();
        abortInFlight();
        callbacks.onConnectionStateChange('reconnecting');

        if (source && source.readyState === EventSource.CLOSED && desiredBounds) {
          const fallback = desiredBounds;
          clearReopen();
          reopenTimer = window.setTimeout(() => {
            reopenTimer = null;
            reopenStream(desiredBounds ?? fallback, 'reconnecting');
          }, REOPEN_DELAY_MS);
        }
      },
    });
  }

  async function sync(): Promise<void> {
    if (closed || !desiredBounds || !clientId) {
      return;
    }

    const target = desiredBounds;
    const activeClientId = clientId;
    const epoch = ++syncEpoch;
    abortInFlight();

    if (isSyncedTo(target)) {
      drainBuffer();
      return;
    }

    const controller = new AbortController();
    inFlight = controller;

    try {
      if (!subscribedBounds || !boundsEqual(target, subscribedBounds)) {
        await updateStreamViewport(activeClientId, target, controller.signal);
        if (closed || epoch !== syncEpoch) {
          return;
        }
        subscribedBounds = target;
      }

      const known = callbacks.getKnownVersions(target);
      const chunks = await fetchChunks(target, known, controller.signal);
      if (closed || epoch !== syncEpoch) {
        return;
      }

      callbacks.onChunksLoaded(chunks, target);
      loadedBounds = target;
      inFlight = null;
      drainBuffer();
    } catch (err: unknown) {
      if (closed || epoch !== syncEpoch || isAbortError(err)) {
        return;
      }

      inFlight = null;
      if (err instanceof ApiError && (err.status === 404 || err.status === 401)) {
        reopenStream(desiredBounds ?? target, 'reconnecting');
        return;
      }

      loadedBounds = null;
      drainBuffer();
      callbacks.onSyncError?.(getErrorMessage(err));
    }
  }

  function start(initialBounds: ViewportBounds): void {
    closed = false;
    reopenStream(initialBounds, 'connecting');
  }

  function scheduleViewportSync(bounds: ViewportBounds): void {
    desiredBounds = bounds;
    if (inFlight === null && isSyncedTo(bounds)) {
      clearDebounce();
      return;
    }

    clearDebounce();
    debounceTimer = window.setTimeout(() => {
      debounceTimer = null;
      void sync();
    }, VIEWPORT_SYNC_DEBOUNCE_MS);
  }

  function syncViewportNow(bounds: ViewportBounds): void {
    desiredBounds = bounds;
    clearDebounce();
    if (clientId) {
      void sync();
    }
  }

  function close(): void {
    closed = true;
    clearDebounce();
    clearReopen();
    abortInFlight();
    if (source) {
      source.close();
      source = null;
    }
    clientId = null;
    subscribedBounds = null;
    loadedBounds = null;
    bufferedEvents = [];
  }

  return {
    start,
    scheduleViewportSync,
    syncViewportNow,
    close,
  };
}
