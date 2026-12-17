import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createSseHub, type SseResponse } from '../src/realtime/sse.ts';

function createSinkResponse(): {
  res: SseResponse;
  writes: string[];
  close(): void;
} {
  const writes: string[] = [];
  const closeListeners: Array<() => void> = [];
  let ended = false;

  const res: SseResponse = {
    get writableEnded(): boolean {
      return ended;
    },
    get destroyed(): boolean {
      return ended;
    },
    setHeader() {},
    flushHeaders() {},
    write(chunk: string): boolean {
      writes.push(chunk);
      return true;
    },
    end() {
      ended = true;
    },
    on(_event: 'close', listener: () => void) {
      closeListeners.push(listener);
    },
  };

  return {
    res,
    writes,
    close(): void {
      ended = true;
      for (const listener of closeListeners) {
        listener();
      }
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('createSseHub micro-batching', () => {
  it('coalesces multiple broadcasts for the same chunk into a single res.write()', async () => {
    const hub = createSseHub({ keepaliveMs: 0, batchMs: 20 });
    const sink = createSinkResponse();

    try {
      hub.connect(sink.res, 'player-1', { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 }, 5_000);
      assert.equal(sink.writes.length, 1);

      hub.broadcast({ chunkId: '0:0', sseData: '1,2,3,0,0,1', placedAtUs: null });
      hub.broadcast({ chunkId: '0:0', sseData: '4,5,6,0,0,2', placedAtUs: null });
      hub.broadcast({ chunkId: '0:0', sseData: '7,8,9,0,0,3', placedAtUs: null });

      // Nothing flushed before the batch window elapses.
      assert.equal(sink.writes.length, 1);

      await delay(40);

      assert.equal(sink.writes.length, 2);
      assert.equal(
        sink.writes[1],
        'data: 1,2,3,0,0,1\n\ndata: 4,5,6,0,0,2\n\ndata: 7,8,9,0,0,3\n\n',
      );
    } finally {
      hub.closeAll();
    }
  });

  it('delivers immediately when batchMs is 0', () => {
    const hub = createSseHub({ keepaliveMs: 0, batchMs: 0 });
    const sink = createSinkResponse();

    try {
      hub.connect(sink.res, 'player-1', { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 }, 5_000);

      hub.broadcast({ chunkId: '0:0', sseData: '1,2,3,0,0,1', placedAtUs: null });
      hub.broadcast({ chunkId: '0:0', sseData: '4,5,6,0,0,2', placedAtUs: null });

      assert.equal(sink.writes.length, 3);
      assert.equal(sink.writes[1], 'data: 1,2,3,0,0,1\n\n');
      assert.equal(sink.writes[2], 'data: 4,5,6,0,0,2\n\n');
    } finally {
      hub.closeAll();
    }
  });

  it('skips clients that move away before flush and cancels pending flushes on closeAll', async () => {
    const hub = createSseHub({ keepaliveMs: 0, batchMs: 25 });
    const sink = createSinkResponse();

    const clientId = hub.connect(
      sink.res,
      'player-1',
      { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 },
      5_000,
    );

    hub.broadcast({ chunkId: '0:0', sseData: '1,2,3,0,0,1', placedAtUs: null });
    hub.updateViewport(clientId, 'player-1', { minCx: 5, maxCx: 5, minCy: 0, maxCy: 0 });

    await delay(45);
    assert.equal(sink.writes.length, 1);

    hub.broadcast({ chunkId: '5:0', sseData: '640,0,2,5,0,1', placedAtUs: null });
    hub.closeAll();
    const writesAfterClose = sink.writes.length;

    await delay(45);
    assert.equal(sink.writes.length, writesAfterClose);
  });
});
