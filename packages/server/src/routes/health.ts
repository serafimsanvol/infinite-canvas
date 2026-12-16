import { Router } from 'express';
import type { Redis } from 'ioredis';
import { READY_PING_TIMEOUT_MS } from '../constants.ts';

export interface HealthRouterDeps {
  redis: Redis;
  isShuttingDown: () => boolean;
  pingTimeoutMs?: number;
}

async function pingRedisWithinTimeout(redis: Redis, timeoutMs: number): Promise<boolean> {
  const pingPromise = redis.ping().then(
    (reply) => reply === 'PONG',
    () => false,
  );

  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      pingPromise,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          resolve(false);
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export function createHealthRouter(deps: HealthRouterDeps): Router {
  const router = Router();
  const pingTimeoutMs = deps.pingTimeoutMs ?? READY_PING_TIMEOUT_MS;

  router
    .route('/healthz')
    .get((_req, res) => {
      res.set('Cache-Control', 'no-store').status(200).json({ status: 'ok' });
    })
    .all((_req, res) => {
      res.set('Allow', 'GET').status(405).json({ error: 'Method not allowed' });
    });

  router
    .route('/readyz')
    .get(async (_req, res) => {
      res.set('Cache-Control', 'no-store');
      if (deps.isShuttingDown()) {
        res.status(503).json({ status: 'not_ready', reason: 'shutting_down' });
        return;
      }

      const redisOk = await pingRedisWithinTimeout(deps.redis, pingTimeoutMs);
      if (!redisOk) {
        res.status(503).json({ status: 'not_ready', reason: 'redis_unavailable' });
        return;
      }

      res.status(200).json({ status: 'ok' });
    })
    .all((_req, res) => {
      res.set('Allow', 'GET').status(405).json({ error: 'Method not allowed' });
    });

  return router;
}
