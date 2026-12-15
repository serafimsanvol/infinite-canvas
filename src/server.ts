import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { createLogger } from './logger.ts';
import { createRedisClient } from './redis/client.ts';

const config = loadConfig();
const logger = createLogger(config.logLevel);
const redis = createRedisClient(config.redisUrl, logger);
const app = createApp({ config, logger, redis });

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
