import { Router } from 'express';
import type { Redis } from 'ioredis';
import type { AppConfig } from '../config.ts';
import type { Logger } from '../logger.ts';
import type { SseHub } from '../realtime/sse.ts';
import { createChunksRouter } from './chunks.ts';
import { createPixelsRouter } from './pixels.ts';
import { createStreamRouter } from './stream.ts';

export interface ApiRouterDeps {
  config: AppConfig;
  logger: Logger;
  redis: Redis;
  sseHub: SseHub;
}

export function createApiRouter(deps: ApiRouterDeps): Router {
  const router = Router();

  router.use('/chunks', createChunksRouter(deps.redis));
  router.use('/pixels', createPixelsRouter(deps.redis, deps.config, deps.logger));
  router.use('/stream', createStreamRouter(deps.sseHub, deps.config));

  router.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  return router;
}
