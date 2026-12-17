import { loadConfig } from './config.ts';
import { OTEL_SCOPE_NAME, initTelemetry } from './otel.ts';
import { startRedisMetrics } from './runtime-metrics.ts';

const config = loadConfig();
const telemetry = initTelemetry(config);

const [
  { createApp },
  { createLogger },
  { createSseHub },
  { closeRedisClient, createRedisClient },
  { startPixelPubSub },
] = await Promise.all([
  import('./app.ts'),
  import('./logger.ts'),
  import('./realtime/sse.ts'),
  import('./redis/client.ts'),
  import('./redis/pubsub.ts'),
]);

const logger = createLogger(config.logLevel);
const redis = createRedisClient(config.redisUrl, logger);
const sseHub = createSseHub();
const pubsub = startPixelPubSub(config.redisUrl, logger, (event) => {
  sseHub.broadcast(event);
});
const redisMetrics = telemetry.enabled
  ? startRedisMetrics(OTEL_SCOPE_NAME, { primary: redis, pubsub: pubsub.subscriber })
  : null;

let isShuttingDown = false;

const app = createApp({
  config,
  logger,
  redis,
  sseHub,
  isShuttingDown: () => isShuttingDown,
});

const server = app.listen(config.port, config.host, () => {
  logger.info(
    { host: config.host, port: config.port, otelEnabled: telemetry.enabled },
    'Server listening',
  );
});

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

    const finishShutdown = async (): Promise<void> => {
      try {
        const results = await Promise.allSettled([pubsub.close(), closeRedisClient(redis)]);
        for (const result of results) {
          if (result.status === 'rejected') {
            logger.error({ err: result.reason }, 'Error closing Redis connection');
          }
        }

        try {
          await telemetry.shutdown();
        } catch (err: unknown) {
          logger.error({ err }, 'Error flushing OpenTelemetry SDK');
        } finally {
          redisMetrics?.stop();
        }
      } finally {
        clearTimeout(forceTimer);
        process.exit(closeErr ? 1 : 0);
      }
    };

    void finishShutdown();
  });

  server.closeIdleConnections();
};

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
