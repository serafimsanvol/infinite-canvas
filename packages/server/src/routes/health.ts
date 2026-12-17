import { Router } from 'express';
import type { Redis } from 'ioredis';
import { READY_PING_TIMEOUT_MS } from '../constants.ts';
import { methodNotAllowed } from '../middleware.ts';
import { raceWithTimeout } from '../redis/client.ts';

export interface HealthRouterDeps {
  redis: Redis;
  isShuttingDown: () => boolean;
  pingTimeoutMs?: number;
}

export function createHealthRouter(deps: HealthRouterDeps): Router {
  const router = Router();
  const pingTimeoutMs = deps.pingTimeoutMs ?? READY_PING_TIMEOUT_MS;

  router
    .route('/healthz')
    .get((_req, res) => {
      res.set('Cache-Control', 'no-store').status(200).json({ status: 'ok' });
    })
    .all(methodNotAllowed('GET'));

  router
    .route('/readyz')
    .get(async (_req, res) => {
      res.set('Cache-Control', 'no-store');
      if (deps.isShuttingDown()) {
        res.status(503).json({ status: 'not_ready', reason: 'shutting_down' });
        return;
      }

      const reply = await raceWithTimeout(deps.redis.ping(), pingTimeoutMs, null);
      if (reply !== 'PONG') {
        res.status(503).json({ status: 'not_ready', reason: 'redis_unavailable' });
        return;
      }

      res.status(200).json({ status: 'ok' });
    })
    .all(methodNotAllowed('GET'));

  return router;
}
