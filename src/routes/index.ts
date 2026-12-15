import { Router } from 'express';
import type { Redis } from 'ioredis';
import type { AppConfig } from '../config.ts';
import type { Logger } from '../logger.ts';
import { createChunksRouter } from './chunks.ts';
import { createPixelsRouter } from './pixels.ts';

export interface ApiRouterDeps {
  config: AppConfig;
  logger: Logger;
  redis: Redis;
}

export function createApiRouter(deps: ApiRouterDeps): Router {
  const router = Router();

  router.use('/chunks', createChunksRouter(deps.redis));
  router.use('/pixels', createPixelsRouter(deps.redis, deps.config, deps.logger));

  router.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  return router;
}
