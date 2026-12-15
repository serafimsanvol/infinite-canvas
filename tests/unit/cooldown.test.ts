import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { Redis } from 'ioredis';
import pino from 'pino';
import { claimCooldown, cooldownKey, releaseCooldown } from '../../src/redis/cooldown.ts';

describe('Redis cooldown helper', () => {
  it('formats per-player cooldown keys', () => {
    assert.equal(cooldownKey('player-123'), 'cooldown:player-123');
  });

  it('bypasses Redis when cooldownMs is 0', async () => {
    const redis = new Redis({ lazyConnect: true });
    const setMock = mock.method(redis, 'set', async () => 'OK');
    try {
      const result = await claimCooldown(redis, 'p1', 0);
      assert.deepEqual(result, { allowed: true });
      assert.equal(setMock.mock.callCount(), 0);
    } finally {
      mock.restoreAll();
      redis.disconnect();
    }
  });

  it('allows write when SET NX PX returns OK and rejects with PTTL otherwise', async () => {
    const redis = new Redis({ lazyConnect: true });
    let active = false;

    mock.method(redis, 'set', async (...args: Array<unknown>) => {
      assert.deepEqual(args, ['cooldown:p1', '1', 'PX', 5_000, 'NX']);
      if (active) {
        return null;
      }
      active = true;
      return 'OK';
    });
    mock.method(redis, 'pttl', async (key: string) => {
      assert.equal(key, 'cooldown:p1');
      return 3_450;
    });

    try {
      assert.deepEqual(await claimCooldown(redis, 'p1', 5_000), { allowed: true });
      assert.deepEqual(await claimCooldown(redis, 'p1', 5_000), {
        allowed: false,
        retryAfterMs: 3_450,
      });
    } finally {
      mock.restoreAll();
      redis.disconnect();
    }
  });

  it('retries SET NX PX once when PTTL indicates key expired in between', async () => {
    const redis = new Redis({ lazyConnect: true });
    let attempts = 0;

    mock.method(redis, 'set', async () => {
      attempts += 1;
      return attempts === 1 ? null : 'OK';
    });
    mock.method(redis, 'pttl', async () => -2);

    try {
      assert.deepEqual(await claimCooldown(redis, 'p1', 5_000), { allowed: true });
      assert.equal(attempts, 2);
    } finally {
      mock.restoreAll();
      redis.disconnect();
    }
  });

  it('clamps retryAfterMs to at least 1 when retry still fails with non-positive PTTL', async () => {
    const redis = new Redis({ lazyConnect: true });
    mock.method(redis, 'set', async () => null);
    mock.method(redis, 'pttl', async () => -2);

    try {
      assert.deepEqual(await claimCooldown(redis, 'p1', 5_000), {
        allowed: false,
        retryAfterMs: 1,
      });
    } finally {
      mock.restoreAll();
      redis.disconnect();
    }
  });

  it('deletes cooldown key on rollback and swallows Redis errors', async () => {
    const redis = new Redis({ lazyConnect: true });
    const logger = pino({ enabled: false });
    const deleted: Array<string> = [];

    mock.method(redis, 'del', async (key: string) => {
      deleted.push(key);
      if (deleted.length === 2) {
        throw new Error('redis down');
      }
      return 1;
    });

    try {
      await releaseCooldown(redis, 'p1', logger);
      await assert.doesNotReject(() => releaseCooldown(redis, 'p2', logger));
      assert.deepEqual(deleted, ['cooldown:p1', 'cooldown:p2']);
    } finally {
      mock.restoreAll();
      redis.disconnect();
    }
  });
});
