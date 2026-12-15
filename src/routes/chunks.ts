import { Router } from 'express';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { readChunks } from '../redis/chunks.ts';
import { viewportBoundsSchema } from '../redis/coords.ts';

const queryIntSchema = z
  .string()
  .regex(/^-?\d+$/, 'Must be an integer')
  .transform(Number);

const chunksQuerySchema = z
  .object({
    minCx: queryIntSchema,
    maxCx: queryIntSchema,
    minCy: queryIntSchema,
    maxCy: queryIntSchema,
  })
  .pipe(viewportBoundsSchema);

export function createChunksRouter(redis: Redis): Router {
  const router = Router();

  router
    .route('/')
    .get(async (req, res) => {
      const { minCx, maxCx, minCy, maxCy } = chunksQuerySchema.parse(req.query);
      const chunks = await readChunks(redis, minCx, maxCx, minCy, maxCy);
      res.json({ chunks });
    })
    .all((_req, res) => {
      res.set('Allow', 'GET').status(405).json({ error: 'Method not allowed' });
    });

  return router;
}
