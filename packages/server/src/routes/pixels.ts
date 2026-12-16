import { pixelWriteRequestSchema } from '@infinite-canvas/shared';
import { Router } from 'express';
import type { Redis } from 'ioredis';
import { resolvePlayerId } from '../auth/cookie.ts';
import type { AppConfig } from '../config.ts';
import type { Logger } from '../logger.ts';
import {
  nowEpochMicros,
  recordCooldownRejection,
  recordPixelPlaced,
  tagActiveHttpRoute,
  withSpan,
} from '../otel.ts';
import { writePixel } from '../redis/chunks.ts';
import { claimCooldown, releaseCooldown } from '../redis/cooldown.ts';

export function createPixelsRouter(redis: Redis, config: AppConfig, logger: Logger): Router {
  const router = Router();

  router
    .route('/')
    .post(async (req, res) => {
      tagActiveHttpRoute('POST', '/api/pixels');
      const { x, y, color } = pixelWriteRequestSchema.parse(req.body);
      const playerId = resolvePlayerId(req, res, config);

      const claim = await withSpan(
        'cooldown.claim',
        { 'cooldown.ms': config.cooldownMs },
        async (span) => {
          const result = await claimCooldown(redis, playerId, config.cooldownMs);
          span.setAttribute('cooldown.allowed', result.allowed);
          if (!result.allowed) {
            span.setAttribute('cooldown.retry_after_ms', result.retryAfterMs);
          }
          return result;
        },
      );
      if (!claim.allowed) {
        recordCooldownRejection();
        const retryAfterSec = Math.max(1, Math.ceil(claim.retryAfterMs / 1000));
        res
          .set('Retry-After', String(retryAfterSec))
          .status(429)
          .json({ error: 'Cooldown active', retryAfterMs: claim.retryAfterMs });
        return;
      }

      try {
        const placedAtUs = nowEpochMicros();
        const { ver } = await writePixel(redis, x, y, color, placedAtUs);
        recordPixelPlaced();
        res.json({ ver, cooldownMs: config.cooldownMs });
      } catch (err: unknown) {
        if (config.cooldownMs > 0) {
          await withSpan('cooldown.release', {}, () => releaseCooldown(redis, playerId, logger));
        }
        throw err;
      }
    })
    .all((_req, res) => {
      res.set('Allow', 'POST').status(405).json({ error: 'Method not allowed' });
    });

  return router;
}
