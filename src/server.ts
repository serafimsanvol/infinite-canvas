import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type ErrorRequestHandler, type Express } from 'express';
import type { Redis } from 'ioredis';
import { ZodError } from 'zod';
import { type AppConfig, loadConfig } from './config.ts';
import { MAX_JSON_BODY_BYTES } from './constants.ts';
import { type Logger, createLogger } from './logger.ts';
import { createRedisClient } from './redis/client.ts';
import { createGetChunksHandler } from './routes/chunks.ts';
import { createPostPixelHandler } from './routes/pixels.ts';

export interface ServerDeps {
  config: AppConfig;
  logger: Logger;
  redis: Redis;
  publicDir: string;
}

function formatZodError(err: ZodError): string {
  const issue = err.issues[0];
  if (!issue) {
    return 'Invalid request';
  }
  const field = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
  return `${field}${issue.message}`;
}

function getHttpErrorStatus(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null || !('status' in err)) {
    return undefined;
  }
  return typeof err.status === 'number' ? err.status : undefined;
}

function createErrorHandler(logger: Logger): ErrorRequestHandler {
  return (err: unknown, req, res, _next) => {
    if (res.headersSent) {
      return;
    }

    if (err instanceof ZodError) {
      res.status(400).json({ error: formatZodError(err) });
      return;
    }

    const status = getHttpErrorStatus(err);
    if (status === 413) {
      res.status(413).json({ error: `Payload exceeds ${MAX_JSON_BODY_BYTES} bytes` });
      return;
    }
    if (status !== undefined && status >= 400 && status < 500) {
      const message = err instanceof Error ? err.message : 'Bad request';
      res.status(status).json({ error: message });
      return;
    }

    logger.error({ err, method: req.method, url: req.originalUrl }, 'Unhandled request error');
    res.status(500).json({ error: 'Internal server error' });
  };
}

export function createApp(deps: ServerDeps): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    const startNs = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      deps.logger.info(
        {
          method: req.method,
          url: req.originalUrl,
          statusCode: res.statusCode,
          durationMs: Math.round(durationMs * 100) / 100,
        },
        'HTTP request',
      );
    });
    next();
  });

  app.use(express.json({ limit: MAX_JSON_BODY_BYTES }));

  app
    .route('/api/chunks')
    .get(createGetChunksHandler(deps.redis))
    .all((_req, res) => {
      res.set('Allow', 'GET').status(405).json({ error: 'Method not allowed' });
    });

  app
    .route('/api/pixels')
    .post(createPostPixelHandler(deps.redis, deps.config))
    .all((_req, res) => {
      res.set('Allow', 'POST').status(405).json({ error: 'Method not allowed' });
    });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use(
    express.static(deps.publicDir, {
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

function start(): void {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const redis = createRedisClient(config.redisUrl, logger);
  const publicDir = fileURLToPath(new URL('../public', import.meta.url));
  const app = createApp({ config, logger, redis, publicDir });

  const server = app.listen(config.port, config.host, () => {
    logger.info({ host: config.host, port: config.port }, 'Server listening');
  });

  let isShuttingDown = false;

  const shutdown = (signal: NodeJS.Signals): void => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    logger.info({ signal }, 'Shutting down server');

    const forceTimer = setTimeout(() => {
      logger.error('Shutdown timed out; forcing exit');
      process.exit(1);
    }, config.shutdownTimeoutMs);
    forceTimer.unref();

    server.close((closeErr) => {
      if (closeErr) {
        logger.error({ err: closeErr }, 'Error closing HTTP server');
      }
      void redis
        .quit()
        .catch((redisErr: unknown) => {
          logger.error({ err: redisErr }, 'Error closing Redis connection');
        })
        .finally(() => {
          clearTimeout(forceTimer);
          process.exit(closeErr ? 1 : 0);
        });
    });
    server.closeIdleConnections();
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

const isEntrypoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  start();
}
