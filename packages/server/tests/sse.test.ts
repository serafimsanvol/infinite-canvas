import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createSseHub, type SseResponse } from '../src/realtime/sse.ts';

interface FakeSseResponse extends SseResponse {
  readonly writes: string[];
  writableEnded: boolean;
  destroyed: boolean;
  writableLength: number;
  emitClose(): void;
}

function createFakeResponse(options?: { accumulateBuffer?: boolean }): FakeSseResponse {
  const closeListeners: Array<() => void> = [];
  const writes: string[] = [];
  const res: FakeSseResponse = {
    writes,
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    setHeader(): void {
      // No-op in unit test fake.
    },
    flushHeaders(): void {
      // No-op in unit test fake.
    },
    write(chunk: string): boolean {
      writes.push(chunk);
      if (options?.accumulateBuffer) {
        res.writableLength += Buffer.byteLength(chunk);
      }
      return true;
    },
    end(): void {
      res.writableEnded = true;
    },
    destroy(): void {
      if (!res.destroyed) {
        res.destroyed = true;
        res.emitClose();
      }
    },
    on(_event: 'close', listener: () => void): void {
      closeListeners.push(listener);
    },
    emitClose(): void {
      for (const listener of closeListeners) {
        listener();
      }
    },
  };
  return res;
}

describe('createSseHub', () => {
  it('micro-batches multiple pixel broadcasts per chunk into one multi-line SSE frame', async () => {
    const hub = createSseHub({ keepaliveMs: 0, batchMs: 30 });
    const res = createFakeResponse();

    try {
      hub.connect(res, 'player-1', { minCx: 0, maxCx: 1, minCy: 0, maxCy: 0 }, 5_000);
      assert.equal(res.writes.length, 1); // init event

      hub.broadcast({ chunkId: '0:0', sseData: '1,2,3,0,0,1', placedAtUs: null });
      hub.broadcast({ chunkId: '0:0', sseData: '4,5,6,0,0,2', placedAtUs: null });
      hub.broadcast({ chunkId: '1:0', sseData: '128,0,7,1,0,1', placedAtUs: null });

      // Buffered until batch interval fires.
      assert.equal(res.writes.length, 1);

      await delay(60);

      assert.equal(res.writes.length, 3);
      assert.equal(res.writes[1], 'data: 1,2,3,0,0,1\ndata: 4,5,6,0,0,2\n\n');
      assert.equal(res.writes[2], 'data: 128,0,7,1,0,1\n\n');
    } finally {
      hub.closeAll();
    }
  });

  it('delivers immediately when batchMs is 0', () => {
    const hub = createSseHub({ keepaliveMs: 0, batchMs: 0 });
    const res = createFakeResponse();

    try {
      hub.connect(res, 'player-1', { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 }, 5_000);
      hub.broadcast({ chunkId: '0:0', sseData: '1,2,3,0,0,1', placedAtUs: null });

      assert.equal(res.writes.length, 2);
      assert.equal(res.writes[1], 'data: 1,2,3,0,0,1\n\n');
    } finally {
      hub.closeAll();
    }
  });

  it('evicts slow consumers whose write buffer exceeds maxBufferBytes', () => {
    const hub = createSseHub({ keepaliveMs: 0, batchMs: 0, maxBufferBytes: 128 });
    const slowRes = createFakeResponse({ accumulateBuffer: true });
    const fastRes = createFakeResponse();

    try {
      hub.connect(slowRes, 'slow', { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 }, 5_000);
      hub.connect(fastRes, 'fast', { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 }, 5_000);
      assert.equal(hub.clientCount, 2);

      for (let i = 1; i <= 10; i++) {
        hub.broadcast({ chunkId: '0:0', sseData: `${i},0,1,0,0,${i}`, placedAtUs: null });
      }

      assert.equal(slowRes.destroyed, true);
      assert.equal(hub.clientCount, 1);
      assert.equal(fastRes.destroyed, false);
      assert.equal(fastRes.writes.length, 11); // init + 10 pixels
    } finally {
      hub.closeAll();
    }
  });

  it('sends periodic keepalives across clients', async () => {
    const hub = createSseHub({ keepaliveMs: 25, batchMs: 0 });
    const resA = createFakeResponse();
    const resB = createFakeResponse();

    try {
      hub.connect(resA, 'p1', { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 }, 5_000);
      hub.connect(resB, 'p2', { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 }, 5_000);

      await delay(70);

      assert.ok(resA.writes.includes(': keepalive\n\n'));
      assert.ok(resB.writes.includes(': keepalive\n\n'));
    } finally {
      hub.closeAll();
    }
  });
});
