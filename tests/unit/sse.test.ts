import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import pino from 'pino';
import { SSE_RETRY_MAX_MS, SSE_RETRY_MIN_MS } from '../../src/constants.ts';
import { createSseHub, type SseResponse } from '../../src/realtime/sse.ts';

class FakeSseResponse extends EventEmitter implements SseResponse {
  headers = new Map<string, string>();
  flushed = false;
  writes: Array<string> = [];
  writableEnded = false;
  destroyed = false;

  setHeader(name: string, value: string): void {
    this.headers.set(name.toLowerCase(), value);
  }

  flushHeaders(): void {
    this.flushed = true;
  }

  write(chunk: string): boolean {
    this.writes.push(chunk);
    return true;
  }

  end(): void {
    this.writableEnded = true;
    this.emit('close');
  }

  disconnect(): void {
    this.destroyed = true;
    this.emit('close');
  }
}

describe('SseHub', () => {
  it('sets SSE headers, emits init event, and filters broadcasts by viewport', () => {
    const hub = createSseHub(pino({ enabled: false }), { keepaliveMs: 0 });
    const resA = new FakeSseResponse();
    const resB = new FakeSseResponse();

    const idA = hub.connect(resA, 'player-a', { minCx: 0, maxCx: 1, minCy: 0, maxCy: 0 }, 5_000);
    hub.connect(resB, 'player-b', { minCx: -1, maxCx: -1, minCy: 0, maxCy: 0 }, 5_000);

    assert.equal(hub.clientCount, 2);
    assert.equal(resA.flushed, true);
    assert.equal(resA.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    assert.equal(resA.headers.get('x-accel-buffering'), 'no');
    assert.equal(
      resA.writes[0],
      `event: init\ndata: ${JSON.stringify({ clientId: idA, cooldownMs: 5_000 })}\n\n`,
    );

    hub.broadcast('10,20,5,0,0,1');
    hub.broadcast('-5,3,2,-1,0,1');
    hub.broadcast('999,999,1,7,7,1');
    hub.broadcast('malformed-message');

    assert.deepEqual(resA.writes.slice(1), ['data: 10,20,5,0,0,1\n\n']);
    assert.deepEqual(resB.writes.slice(1), ['data: -5,3,2,-1,0,1\n\n']);

    hub.closeAll();
  });

  it('updates viewport subscriptions in place and enforces player ownership', () => {
    const hub = createSseHub(pino({ enabled: false }), { keepaliveMs: 0 });
    const res = new FakeSseResponse();

    const clientId = hub.connect(
      res,
      'player-a',
      { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 },
      5_000,
    );

    assert.equal(
      hub.updateViewport(clientId, 'player-other', { minCx: 2, maxCx: 2, minCy: 0, maxCy: 0 }),
      false,
    );
    assert.equal(
      hub.updateViewport('unknown-id', 'player-a', { minCx: 2, maxCx: 2, minCy: 0, maxCy: 0 }),
      false,
    );
    assert.equal(
      hub.updateViewport(clientId, 'player-a', { minCx: 2, maxCx: 2, minCy: 0, maxCy: 0 }),
      true,
    );

    hub.broadcast('0,0,5,0,0,2');
    hub.broadcast('260,0,6,2,0,1');

    assert.deepEqual(res.writes.slice(1), ['data: 260,0,6,2,0,1\n\n']);

    res.disconnect();
    assert.equal(hub.clientCount, 0);
  });

  it('sends periodic keepalives and closes all streams with randomized retry jitter', async () => {
    const hub = createSseHub(pino({ enabled: false }), { keepaliveMs: 15 });
    const res = new FakeSseResponse();

    hub.connect(res, 'player-a', { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 }, 5_000);

    await new Promise((resolve) => {
      setTimeout(resolve, 40);
    });

    assert.ok(res.writes.includes(': keepalive\n\n'), 'Expected keepalive comment');

    hub.closeAll();

    assert.equal(hub.clientCount, 0);
    assert.equal(res.writableEnded, true);

    const lastWrite = res.writes.at(-1);
    assert.ok(lastWrite, 'Expected retry frame before end');
    const match = /^retry: (\d+)\n\n$/.exec(lastWrite);
    assert.ok(match?.[1], `Unexpected retry frame: ${lastWrite}`);
    const retryMs = Number(match[1]);
    assert.ok(retryMs >= SSE_RETRY_MIN_MS && retryMs <= SSE_RETRY_MAX_MS);
  });
});
