import type { Redis } from 'ioredis';
import type { Logger } from '../logger.ts';
import { withRedisSpan } from '../otel.ts';

export type CooldownClaimResult = { allowed: true } | { allowed: false; retryAfterMs: number };

export function cooldownKey(playerId: string): string {
  return `cooldown:${playerId}`;
}

export async function claimCooldown(
  redis: Redis,
  playerId: string,
  cooldownMs: number,
): Promise<CooldownClaimResult> {
  return withRedisSpan(
    'cooldown.claim',
    'cooldown.claim',
    { 'cooldown.ms': cooldownMs },
    async (span) => {
      if (cooldownMs <= 0) {
        span.setAttribute('cooldown.allowed', true);
        return { allowed: true };
      }

      const key = cooldownKey(playerId);
      const acquired = await redis.set(key, '1', 'PX', cooldownMs, 'NX');
      if (acquired === 'OK') {
        span.setAttribute('cooldown.allowed', true);
        return { allowed: true };
      }

      let pttl = await redis.pttl(key);
      if (pttl <= 0) {
        const retried = await redis.set(key, '1', 'PX', cooldownMs, 'NX');
        if (retried === 'OK') {
          span.setAttribute('cooldown.allowed', true);
          return { allowed: true };
        }
        pttl = await redis.pttl(key);
      }

      const retryAfterMs = Math.max(1, pttl);
      span.setAttribute('cooldown.allowed', false);
      span.setAttribute('cooldown.retry_after_ms', retryAfterMs);
      return { allowed: false, retryAfterMs };
    },
  );
}

export async function releaseCooldown(
  redis: Redis,
  playerId: string,
  logger: Logger,
): Promise<void> {
  try {
    await withRedisSpan('cooldown.release', 'cooldown.release', {}, async () => {
      await redis.del(cooldownKey(playerId));
    });
  } catch (err: unknown) {
    logger.warn({ err, playerId }, 'Failed to roll back player cooldown');
  }
}
