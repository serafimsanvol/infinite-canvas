import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { createLogger } from './logger.ts';
import { createSseHub } from './realtime/sse.ts';
import { createRedisClient } from './redis/client.ts';
import { startPixelPubSub } from './redis/pubsub.ts';

const config = loadConfig();
const logger = createLogger(config.logLevel);
const redis = createRedisClient(config.redisUrl, logger);
const sseHub = createSseHub(logger);
const pubsub = startPixelPubSub(config.redisUrl, logger, (message) => {
  sseHub.broadcast(message);
});
const app = createApp({ config, logger, redis, sseHub });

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

  sseHub.closeAll();

  server.close((closeErr) => {
    if (closeErr) {
      logger.error({ err: closeErr }, 'Error closing HTTP server');
    }
    const closeRedis = async (): Promise<void> => {
      try {
        const results = await Promise.allSettled([pubsub.close(), redis.quit()]);
        for (const result of results) {
          if (result.status === 'rejected') {
            logger.error({ err: result.reason }, 'Error closing Redis connection');
          }
        }
      } finally {
        clearTimeout(forceTimer);
        process.exit(closeErr ? 1 : 0);
      }
    };
    void closeRedis();
  });
  server.closeIdleConnections();
};

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
