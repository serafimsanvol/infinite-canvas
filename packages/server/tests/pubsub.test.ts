import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parsePubSubPixelMessage } from '../src/redis/pubsub.ts';

describe('parsePubSubPixelMessage', () => {
  it('parses valid 7-field Redis Pub/Sub pixel messages', () => {
    assert.deepEqual(parsePubSubPixelMessage('-5,12,7,-1,0,4,1700000000123456'), {
      chunkId: '-1:0',
      sseData: '-5,12,7,-1,0,4',
      placedAtUs: 1_700_000_000_123_456,
    });
  });

  it('normalizes non-positive or non-numeric timestamps to null', () => {
    assert.deepEqual(parsePubSubPixelMessage('0,0,5,0,0,1,0'), {
      chunkId: '0:0',
      sseData: '0,0,5,0,0,1',
      placedAtUs: null,
    });
    assert.deepEqual(parsePubSubPixelMessage('0,0,5,0,0,1,nan'), {
      chunkId: '0:0',
      sseData: '0,0,5,0,0,1',
      placedAtUs: null,
    });
  });

  it('rejects malformed messages and wrong field counts', () => {
    assert.equal(parsePubSubPixelMessage('0,0,5,0,0,1'), null);
    assert.equal(parsePubSubPixelMessage('0,0,5,1.5,0,1,123'), null);
    assert.equal(parsePubSubPixelMessage('0,0,5,,0,1,123'), null);
    assert.equal(parsePubSubPixelMessage('bad'), null);
  });
});
