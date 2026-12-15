import { Router } from 'express';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { AppConfig } from '../config.ts';
import { writePixel } from '../redis/chunks.ts';
import { colorSchema, int32Schema } from '../redis/coords.ts';

const pixelBodySchema = z.object({
  x: int32Schema,
  y: int32Schema,
  color: colorSchema,
});

export function createPixelsRouter(redis: Redis, config: AppConfig): Router {
  const router = Router();

  router
    .route('/')
    .post(async (req, res) => {
      const { x, y, color } = pixelBodySchema.parse(req.body);
      const { ver } = await writePixel(redis, x, y, color);
      res.json({ ver, cooldownMs: config.cooldownMs });
    })
    .all((_req, res) => {
      res.set('Allow', 'POST').status(405).json({ error: 'Method not allowed' });
    });

  return router;
}
