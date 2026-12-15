import { Router } from 'express';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { resolvePlayerId } from '../auth/cookie.ts';
import type { AppConfig } from '../config.ts';
import type { Logger } from '../logger.ts';
import { writePixel } from '../redis/chunks.ts';
import { claimCooldown, releaseCooldown } from '../redis/cooldown.ts';
import { colorSchema, int32Schema } from '../redis/coords.ts';

const pixelBodySchema = z.object({
  x: int32Schema,
  y: int32Schema,
  color: colorSchema,
});

export function createPixelsRouter(redis: Redis, config: AppConfig, logger: Logger): Router {
  const router = Router();

  router
    .route('/')
    .post(async (req, res) => {
      const { x, y, color } = pixelBodySchema.parse(req.body);
      const playerId = resolvePlayerId(req, res, config);

      const claim = await claimCooldown(redis, playerId, config.cooldownMs);
      if (!claim.allowed) {
        const retryAfterSec = Math.max(1, Math.ceil(claim.retryAfterMs / 1000));
        res
          .set('Retry-After', String(retryAfterSec))
          .status(429)
          .json({ error: 'Cooldown active', retryAfterMs: claim.retryAfterMs });
        return;
      }

      try {
        const { ver } = await writePixel(redis, x, y, color);
        res.json({ ver, cooldownMs: config.cooldownMs });
      } catch (err: unknown) {
        if (config.cooldownMs > 0) {
          await releaseCooldown(redis, playerId, logger);
        }
        throw err;
      }
    })
    .all((_req, res) => {
      res.set('Allow', 'POST').status(405).json({ error: 'Method not allowed' });
    });

  return router;
}
