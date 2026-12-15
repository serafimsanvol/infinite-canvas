import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Redis } from 'ioredis';
import { type AppConfig, loadConfig } from './config.ts';
import { type Logger, createLogger } from './logger.ts';
import { createRedisClient } from './redis/client.ts';
import { handleGetChunks } from './routes/chunks.ts';
import { HttpError, sendError } from './routes/http.ts';
import { handlePostPixel } from './routes/pixels.ts';
import { serveStatic } from './routes/static.ts';

export interface ServerDeps {
  config: AppConfig;
  logger: Logger;
  redis: Redis;
  publicDir: string;
}

async function routeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  } catch {
    throw new HttpError(400, 'Invalid request URL');
  }

  if (url.pathname === '/api/chunks') {
    if (req.method !== 'GET') {
      sendError(res, 405, 'Method not allowed', { Allow: 'GET' });
      return;
    }
    await handleGetChunks(res, url, deps.redis);
    return;
  }

  if (url.pathname === '/api/pixels') {
    if (req.method !== 'POST') {
      sendError(res, 405, 'Method not allowed', { Allow: 'POST' });
      return;
    }
    await handlePostPixel(req, res, deps.redis, deps.config);
    return;
  }

  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    sendError(res, 404, 'Not found');
    return;
  }

  await serveStatic(req, res, url, deps.publicDir);
}

export function createAppServer(deps: ServerDeps): Server {
  return createServer((req, res) => {
    const startNs = process.hrtime.bigint();

    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      deps.logger.info(
        {
          method: req.method,
          url: req.url,
          statusCode: res.statusCode,
          durationMs: Math.round(durationMs * 100) / 100,
        },
        'HTTP request',
      );
    });

    void routeRequest(req, res, deps).catch((err: unknown) => {
      if (err instanceof HttpError) {
        if (!res.headersSent) {
          sendError(res, err.statusCode, err.message);
        }
        return;
      }

      deps.logger.error({ err, method: req.method, url: req.url }, 'Unhandled request error');
      if (!res.headersSent) {
        sendError(res, 500, 'Internal server error');
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });
}

function start(): void {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const redis = createRedisClient(config.redisUrl, logger);
  const publicDir = fileURLToPath(new URL('../public', import.meta.url));
  const server = createAppServer({ config, logger, redis, publicDir });

  server.listen(config.port, config.host, () => {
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
