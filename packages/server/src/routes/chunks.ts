import { chunksQuerySchema } from '@infinite-canvas/shared';
import { Router } from 'express';
import type { Redis } from 'ioredis';
import { recordViewportChunksFetched, tagActiveHttpRoute } from '../otel.ts';
import { readChunks } from '../redis/chunks.ts';

export function createChunksRouter(redis: Redis): Router {
  const router = Router();

  if (typeof router.query !== 'function') {
    throw new Error('Express router does not support HTTP QUERY method');
  }

  router.query('/', async (req, res) => {
    tagActiveHttpRoute('QUERY', '/api/chunks');
    const { minCx, maxCx, minCy, maxCy, known } = chunksQuerySchema.parse(req.body);
    const chunks = await readChunks(redis, minCx, maxCx, minCy, maxCy, known);
    recordViewportChunksFetched(chunks.length);
    res.json({ chunks });
  });

  router.all('/', (_req, res) => {
    res.set('Allow', 'QUERY').status(405).json({ error: 'Method not allowed' });
  });

  return router;
}
