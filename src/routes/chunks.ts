import { Router } from 'express';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { readChunks } from '../redis/chunks.ts';
import { knownChunksSchema, viewportBoundsSchema } from '../redis/coords.ts';

const chunksQuerySchema = viewportBoundsSchema.and(
  z.object({
    known: knownChunksSchema.optional(),
  }),
);

export function createChunksRouter(redis: Redis): Router {
  const router = Router();

  if (typeof router.query !== 'function') {
    throw new Error('Express router does not support HTTP QUERY method');
  }

  router.query('/', async (req, res) => {
    const { minCx, maxCx, minCy, maxCy, known } = chunksQuerySchema.parse(req.body);
    const chunks = await readChunks(redis, minCx, maxCx, minCy, maxCy, known);
    res.json({ chunks });
  });

  router.all('/', (_req, res) => {
    res.set('Allow', 'QUERY').status(405).json({ error: 'Method not allowed' });
  });

  return router;
}
