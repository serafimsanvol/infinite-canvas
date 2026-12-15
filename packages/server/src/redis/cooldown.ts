import type { Redis } from 'ioredis';
import type { Logger } from '../logger.ts';

export type CooldownClaimResult = { allowed: true } | { allowed: false; retryAfterMs: number };

export function cooldownKey(playerId: string): string {
  return `cooldown:${playerId}`;
}

export async function claimCooldown(
  redis: Redis,
  playerId: string,
  cooldownMs: number,
): Promise<CooldownClaimResult> {
  if (cooldownMs <= 0) {
    return { allowed: true };
  }

  const key = cooldownKey(playerId);
  const acquired = await redis.set(key, '1', 'PX', cooldownMs, 'NX');
  if (acquired === 'OK') {
    return { allowed: true };
  }

  let pttl = await redis.pttl(key);
  if (pttl <= 0) {
    const retried = await redis.set(key, '1', 'PX', cooldownMs, 'NX');
    if (retried === 'OK') {
      return { allowed: true };
    }
    pttl = await redis.pttl(key);
  }

  return {
    allowed: false,
    retryAfterMs: Math.max(1, pttl),
  };
}

export async function releaseCooldown(
  redis: Redis,
  playerId: string,
  logger: Logger,
): Promise<void> {
  try {
    await redis.del(cooldownKey(playerId));
  } catch (err: unknown) {
    logger.warn({ err, playerId }, 'Failed to roll back player cooldown');
  }
}
