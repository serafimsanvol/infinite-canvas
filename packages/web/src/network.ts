import type {
  ChunkPayload,
  KnownChunkVersions,
  SseInitEvent,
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

export function shouldApplyPixelEvent(eventVer: number, currentChunkVer: number): boolean {
  return eventVer > currentChunkVer;
}

export interface NetworkSyncCallbacks {
  getKnownVersions(bounds: ViewportBounds): KnownChunkVersions;
  onConnectionStateChange(state: ConnectionState): void;
  onInit?(event: SseInitEvent): void;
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
  let streamUrlBounds: ViewportBounds | null = null;
  let currentBounds: ViewportBounds | null = null;
  let syncedBounds: ViewportBounds | null = null;
  let syncing = false;
  let bufferedEvents: SsePixelEvent[] = [];
  let syncEpoch = 0;
  let abortController: AbortController | null = null;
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

  function abortInFlightSync(): void {
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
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
    clearReopen();
    abortInFlightSync();
    if (source) {
      source.close();
      source = null;
    }

    clientId = null;
    streamUrlBounds = bounds;
    currentBounds = bounds;
    syncedBounds = null;
    syncing = true;
    bufferedEvents = [];
    callbacks.onConnectionStateChange(state);

    source = openPixelStream(bounds, {
      onInit: (initEvent) => {
        if (closed) {
          return;
        }
        clientId = initEvent.clientId;
        callbacks.onConnectionStateChange('connected');
        callbacks.onInit?.(initEvent);
        void runSync(true);
      },
      onPixel: (pixelEvent) => {
        if (closed) {
          return;
        }
        if (syncing) {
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
        syncing = true;
        abortInFlightSync();
        callbacks.onConnectionStateChange('reconnecting');

        if (source && source.readyState === EventSource.CLOSED && currentBounds) {
          const target = currentBounds;
          clearReopen();
          reopenTimer = window.setTimeout(() => {
            reopenTimer = null;
            reopenStream(currentBounds ?? target, 'reconnecting');
          }, REOPEN_DELAY_MS);
        }
      },
    });
  }

  async function runSync(isReconnectOrInit: boolean): Promise<void> {
    if (closed || !currentBounds || !clientId) {
      return;
    }

    const targetBounds = currentBounds;
    const activeClientId = clientId;
    if (!isReconnectOrInit && syncedBounds && boundsEqual(targetBounds, syncedBounds)) {
      return;
    }

    const epoch = ++syncEpoch;
    abortInFlightSync();
    const controller = new AbortController();
    abortController = controller;
    syncing = true;

    try {
      const needsViewportPut =
        !isReconnectOrInit ||
        streamUrlBounds === null ||
        !boundsEqual(targetBounds, streamUrlBounds);

      if (needsViewportPut) {
        await updateStreamViewport(activeClientId, targetBounds, controller.signal);
        if (closed || epoch !== syncEpoch) {
          return;
        }
      }

      const known = callbacks.getKnownVersions(targetBounds);
      const chunks = await fetchChunks(targetBounds, known, controller.signal);
      if (closed || epoch !== syncEpoch) {
        return;
      }

      callbacks.onChunksLoaded(chunks, targetBounds);
      syncedBounds = targetBounds;
      syncing = false;
      abortController = null;
      drainBuffer();
    } catch (err: unknown) {
      if (closed || epoch !== syncEpoch || isAbortError(err)) {
        return;
      }

      if (err instanceof ApiError && (err.status === 404 || err.status === 401)) {
        reopenStream(currentBounds ?? targetBounds, 'reconnecting');
        return;
      }

      syncedBounds = null;
      syncing = false;
      abortController = null;
      drainBuffer();
      callbacks.onSyncError?.(getErrorMessage(err));
    }
  }

  function start(initialBounds: ViewportBounds): void {
    closed = false;
    reopenStream(initialBounds, 'connecting');
  }

  function scheduleViewportSync(bounds: ViewportBounds): void {
    currentBounds = bounds;
    if (syncedBounds && boundsEqual(bounds, syncedBounds) && !syncing) {
      clearDebounce();
      return;
    }

    clearDebounce();
    debounceTimer = window.setTimeout(() => {
      debounceTimer = null;
      void runSync(false);
    }, VIEWPORT_SYNC_DEBOUNCE_MS);
  }

  function syncViewportNow(bounds: ViewportBounds): void {
    currentBounds = bounds;
    clearDebounce();
    if (clientId) {
      void runSync(false);
    }
  }

  function close(): void {
    closed = true;
    clearDebounce();
    clearReopen();
    abortInFlightSync();
    if (source) {
      source.close();
      source = null;
    }
    clientId = null;
    bufferedEvents = [];
  }

  return {
    start,
    scheduleViewportSync,
    syncViewportNow,
    close,
  };
}
