import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { boundsEqual, shouldApplyPixelEvent } from '../src/network.ts';
import { createPendingPixelTracker } from '../src/optimistic.ts';

describe('createPendingPixelTracker', () => {
  it('rolls back an unconfirmed optimistic pixel on failure', () => {
    const tracker = createPendingPixelTracker();
    const pending = tracker.record(10, -5, 0, -1, 0, 5, 3);

    const reverted = tracker.rollback(10, -5, pending.seq);
    assert.ok(reverted);
    assert.equal(reverted.prevColor, 0);
    assert.equal(tracker.size, 0);
  });

  it('does not roll back when a newer SSE update overwrote the same pixel', () => {
    const tracker = createPendingPixelTracker();
    const pending = tracker.record(10, 10, 0, 0, 0, 5, 5);

    tracker.onSsePixel(10, 10, 6);
    assert.equal(tracker.rollback(10, 10, pending.seq), null);
  });

  it('still rolls back when SSE updated a different pixel in the same chunk', () => {
    const tracker = createPendingPixelTracker();
    const pending = tracker.record(10, 10, 0, 0, 2, 5, 5);

    tracker.onSsePixel(11, 10, 6);
    const reverted = tracker.rollback(10, 10, pending.seq);
    assert.ok(reverted);
    assert.equal(reverted.prevColor, 2);
  });

  it('reconciles chunk loads by dropping superseded pending pixels and preserving in-flight ones', () => {
    const tracker = createPendingPixelTracker();
    const p1 = tracker.record(1, 1, 0, 0, 0, 4, 5);
    const p2 = tracker.record(2, 2, 0, 0, 0, 9, 8);

    const preserved = tracker.reconcileChunk(0, 0, 6);
    assert.deepEqual(
      preserved.map((p) => p.seq),
      [p2.seq],
    );
    assert.equal(tracker.rollback(1, 1, p1.seq), null);
    assert.ok(tracker.rollback(2, 2, p2.seq));
  });
});

describe('network sync helpers', () => {
  it('filters pixel versions and compares viewport bounds', () => {
    assert.equal(shouldApplyPixelEvent(5, 5), false);
    assert.equal(shouldApplyPixelEvent(4, 5), false);
    assert.equal(shouldApplyPixelEvent(6, 5), true);

    assert.equal(
      boundsEqual(
        { minCx: -1, maxCx: 1, minCy: -2, maxCy: 2 },
        { minCx: -1, maxCx: 1, minCy: -2, maxCy: 2 },
      ),
      true,
    );
    assert.equal(
      boundsEqual(
        { minCx: -1, maxCx: 1, minCy: -2, maxCy: 2 },
        { minCx: 0, maxCx: 1, minCy: -2, maxCy: 2 },
      ),
      false,
    );
  });
});
