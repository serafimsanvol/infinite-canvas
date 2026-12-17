import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import type { Redis } from 'ioredis';
import type { AppConfig } from './config.ts';
import { MAX_JSON_BODY_BYTES } from '@infinite-canvas/shared';
import type { Logger } from './logger.ts';
import {
  createActiveRequestsMiddleware,
  createErrorHandler,
  createRequestLogger,
} from './middleware.ts';
import type { SseHub } from './realtime/sse.ts';
import { createHealthRouter } from './routes/health.ts';
import { createApiRouter } from './routes/index.ts';

const DEFAULT_PUBLIC_DIR = fileURLToPath(new URL('../../web/dist', import.meta.url));

export interface AppDeps {
  config: AppConfig;
  logger: Logger;
  redis: Redis;
  sseHub: SseHub;
  isShuttingDown?: () => boolean;
  readyPingTimeoutMs?: number;
  publicDir?: string;
}

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(createActiveRequestsMiddleware());
  app.use(createRequestLogger(deps.logger));
  app.use(
    createHealthRouter({
      redis: deps.redis,
      isShuttingDown: deps.isShuttingDown ?? (() => false),
      ...(deps.readyPingTimeoutMs !== undefined ? { pingTimeoutMs: deps.readyPingTimeoutMs } : {}),
    }),
  );
  app.use(express.json({ limit: MAX_JSON_BODY_BYTES }));
  app.use(
    '/api',
    createApiRouter({
      config: deps.config,
      logger: deps.logger,
      redis: deps.redis,
      sseHub: deps.sseHub,
    }),
  );

  app.use(
    express.static(deps.publicDir ?? DEFAULT_PUBLIC_DIR, {
      setHeaders: (res) => {
        res.setHeader('Cache-Control', 'no-cache');
      },
    }),
  );

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use(createErrorHandler(deps.logger));

  return app;
}
