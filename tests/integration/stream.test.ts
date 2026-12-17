import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  MAX_JSON_BODY_BYTES,
  parseSsePixelBatch,
  parseSsePixelMessage,
} from '@infinite-canvas/shared';
import { SSE_RETRY_MAX_MS, SSE_RETRY_MIN_MS } from '../../packages/server/src/constants.ts';
import { createTestHarness, openSseClient, type TestHarness } from './helpers.ts';

describe('/api/stream & Redis Pub/Sub fan-out (integration)', () => {
  let harness: TestHarness;

  before(async () => {
    harness = await createTestHarness({ cooldownMs: 0, keepaliveMs: 0 });
  });

  beforeEach(async () => {
    await harness.flushRedis();
  });

  after(async () => {
    await harness.close();
  });

  async function paint(x: number, y: number, color: number): Promise<void> {
    const res = await fetch(`${harness.baseUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x, y, color }),
    });
    assert.equal(res.status, 200);
  }

  it('streams init event, filters Redis Pub/Sub broadcasts by viewport, and updates viewport in place', async () => {
    const clientA = await openSseClient(
      `${harness.baseUrl}/api/stream?minCx=0&maxCx=0&minCy=0&maxCy=0`,
    );
    const clientB = await openSseClient(
      `${harness.baseUrl}/api/stream?minCx=-1&maxCx=-1&minCy=0&maxCy=0`,
    );

    try {
      assert.equal(
        clientA.response.headers.get('content-type'),
        'text/event-stream; charset=utf-8',
      );
      assert.equal(clientA.response.headers.get('x-accel-buffering'), 'no');
      assert.ok(clientA.cookiePair, 'Expected Set-Cookie on GET /api/stream');
      assert.equal(clientA.init.cooldownMs, 0);

      // Paint inside clientA's viewport (chunk 0:0) -> only clientA receives it.
      await paint(10, 20, 5);
      const frameA1 = await clientA.nextFrame();
      assert.ok(frameA1 && frameA1.startsWith('data: '));
      assert.deepEqual(parseSsePixelMessage(frameA1.slice('data: '.length)), {
        x: 10,
        y: 20,
        color: 5,
        cx: 0,
        cy: 0,
        ver: 1,
      });
      await clientB.expectNoFrame();

      // Paint inside clientB's viewport (chunk -1:0) -> only clientB receives it.
      await paint(-5, 3, 2);
      const frameB1 = await clientB.nextFrame();
      assert.ok(frameB1 && frameB1.startsWith('data: '));
      assert.deepEqual(parseSsePixelMessage(frameB1.slice('data: '.length)), {
        x: -5,
        y: 3,
        color: 2,
        cx: -1,
        cy: 0,
        ver: 1,
      });
      await clientA.expectNoFrame();

      // Move clientA's viewport to chunk 2:0.
      const moveRes = await fetch(
        `${harness.baseUrl}/api/stream/${clientA.init.clientId}/viewport`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json', cookie: clientA.cookiePair },
          body: JSON.stringify({ minCx: 2, maxCx: 2, minCy: 0, maxCy: 0 }),
        },
      );
      assert.equal(moveRes.status, 204);

      // Old chunk 0:0 is no longer delivered to clientA; new chunk 2:0 is delivered.
      await paint(11, 20, 6);
      await clientA.expectNoFrame();

      await paint(260, 0, 9);
      const frameA2 = await clientA.nextFrame();
      assert.ok(frameA2 && frameA2.startsWith('data: '));
      assert.deepEqual(parseSsePixelMessage(frameA2.slice('data: '.length)), {
        x: 260,
        y: 0,
        color: 9,
        cx: 2,
        cy: 0,
        ver: 1,
      });

      // Multiple rapid writes in one chunk coalesce into a single multi-line SSE batch frame.
      await Promise.all([paint(261, 1, 3), paint(262, 2, 4), paint(263, 3, 5)]);
      const batchFrame = await clientA.nextFrame();
      assert.ok(batchFrame && batchFrame.startsWith('data: '));
      const payload = batchFrame
        .split('\n')
        .map((line) => (line.startsWith('data: ') ? line.slice('data: '.length) : ''))
        .join('\n');
      const batchEvents = parseSsePixelBatch(payload);
      assert.equal(batchEvents.length, 3);
      assert.deepEqual(
        batchEvents.map((e) => e.x).toSorted((a, b) => a - b),
        [261, 262, 263],
      );
    } finally {
      await Promise.all([clientA.close(), clientB.close()]);
    }
  });

  it('enforces cookie ownership, validation, body caps, and HTTP methods on stream routes', async () => {
    const owner = await openSseClient(
      `${harness.baseUrl}/api/stream?minCx=0&maxCx=0&minCy=0&maxCy=0`,
    );
    const other = await openSseClient(
      `${harness.baseUrl}/api/stream?minCx=0&maxCx=0&minCy=0&maxCy=0`,
    );

    try {
      assert.ok(owner.cookiePair);
      assert.ok(other.cookiePair);
      const viewportUrl = `${harness.baseUrl}/api/stream/${owner.init.clientId}/viewport`;
      const validBody = JSON.stringify({ minCx: 1, maxCx: 1, minCy: 0, maxCy: 0 });

      const unauth = await fetch(viewportUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });
      assert.equal(unauth.status, 401);

      const tampered = await fetch(viewportUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: 'player_id=tampered.value' },
        body: validBody,
      });
      assert.equal(tampered.status, 401);

      const wrongOwner = await fetch(viewportUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: other.cookiePair },
        body: validBody,
      });
      assert.equal(wrongOwner.status, 404);

      const unknownClient = await fetch(`${harness.baseUrl}/api/stream/unknown-client/viewport`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: owner.cookiePair },
        body: validBody,
      });
      assert.equal(unknownClient.status, 404);

      const invalidBody = await fetch(viewportUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: owner.cookiePair },
        body: JSON.stringify({ minCx: 5, maxCx: 1, minCy: 0, maxCy: 0 }),
      });
      assert.equal(invalidBody.status, 400);

      const oversized = await fetch(viewportUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: owner.cookiePair },
        body: JSON.stringify({
          minCx: 0,
          maxCx: 0,
          minCy: 0,
          maxCy: 0,
          pad: 'a'.repeat(MAX_JSON_BODY_BYTES),
        }),
      });
      assert.equal(oversized.status, 413);

      const badQuery = await fetch(
        `${harness.baseUrl}/api/stream?minCx=0&maxCx=40&minCy=0&maxCy=0`,
      );
      assert.equal(badQuery.status, 400);

      const badStreamMethod = await fetch(`${harness.baseUrl}/api/stream`, { method: 'POST' });
      assert.equal(badStreamMethod.status, 405);
      assert.equal(badStreamMethod.headers.get('allow'), 'GET');

      const badViewportMethod = await fetch(viewportUrl, { method: 'POST' });
      assert.equal(badViewportMethod.status, 405);
      assert.equal(badViewportMethod.headers.get('allow'), 'PUT');
    } finally {
      await Promise.all([owner.close(), other.close()]);
    }
  });
});

describe('/api/stream keepalives and shutdown jitter (integration)', () => {
  let harness: TestHarness;

  before(async () => {
    harness = await createTestHarness({ cooldownMs: 0, keepaliveMs: 25 });
  });

  after(async () => {
    await harness.close();
  });

  it('sends periodic keepalives and randomized retry jitter on closeAll', async () => {
    const client = await openSseClient(
      `${harness.baseUrl}/api/stream?minCx=0&maxCx=0&minCy=0&maxCy=0`,
    );

    const keepalive = await client.nextFrame(500);
    assert.equal(keepalive, ': keepalive');

    harness.sseHub.closeAll();

    const drainRetryFrame = async (found: string | null): Promise<string | null> => {
      const frame = await client.nextFrame(500);
      if (frame === null) {
        return found;
      }
      return drainRetryFrame(frame.startsWith('retry: ') ? frame : found);
    };
    const retryFrame = await drainRetryFrame(null);

    assert.ok(retryFrame, 'Expected retry frame before stream close');
    const match = /^retry: (\d+)$/.exec(retryFrame);
    assert.ok(match?.[1], `Unexpected retry frame: ${retryFrame}`);
    const retryMs = Number(match[1]);
    assert.ok(
      retryMs >= SSE_RETRY_MIN_MS && retryMs <= SSE_RETRY_MAX_MS,
      `Expected retry jitter in [${SSE_RETRY_MIN_MS}, ${SSE_RETRY_MAX_MS}], got ${retryMs}`,
    );
  });
});
