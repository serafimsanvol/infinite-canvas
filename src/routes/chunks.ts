import { Router } from 'express';
import type { Redis } from 'ioredis';
import { readChunks } from '../redis/chunks.ts';
import { viewportBoundsSchema } from '../redis/coords.ts';

export function createChunksRouter(redis: Redis): Router {
  const router = Router();

  if (typeof router.query !== 'function') {
    throw new Error('Express router does not support HTTP QUERY method');
  }

  router.query('/', async (req, res) => {
    const { minCx, maxCx, minCy, maxCy } = viewportBoundsSchema.parse(req.body);
    const chunks = await readChunks(redis, minCx, maxCx, minCy, maxCy);
    res.json({ chunks });
  });

  router.all('/', (_req, res) => {
    res.set('Allow', 'QUERY').status(405).json({ error: 'Method not allowed' });
  });

  return router;
}
