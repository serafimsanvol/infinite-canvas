import type { RequestHandler } from 'express';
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

export function createPostPixelHandler(redis: Redis, config: AppConfig): RequestHandler {
  return async (req, res) => {
    const { x, y, color } = pixelBodySchema.parse(req.body);
    const { ver } = await writePixel(redis, x, y, color);
    res.json({ ver, cooldownMs: config.cooldownMs });
  };
}
