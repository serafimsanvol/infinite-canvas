import { streamQuerySchema, viewportBoundsSchema } from '@infinite-canvas/shared';
import { Router } from 'express';
import { getPlayerId, resolvePlayerId } from '../auth/cookie.ts';
import type { AppConfig } from '../config.ts';
import { tagActiveHttpRoute } from '../otel.ts';
import type { SseHub } from '../realtime/sse.ts';

export function createStreamRouter(sseHub: SseHub, config: AppConfig): Router {
  const router = Router();

  router
    .route('/')
    .get((req, res) => {
      tagActiveHttpRoute('GET', '/api/stream');
      const bounds = streamQuerySchema.parse(req.query);
      const playerId = resolvePlayerId(req, res, config);
      sseHub.connect(res, playerId, bounds, config.cooldownMs);
    })
    .all((_req, res) => {
      res.set('Allow', 'GET').status(405).json({ error: 'Method not allowed' });
    });

  router
    .route('/:clientId/viewport')
    .put((req, res) => {
      tagActiveHttpRoute('PUT', '/api/stream/:clientId/viewport');
      const playerId = getPlayerId(req, config);
      if (!playerId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const bounds = viewportBoundsSchema.parse(req.body);
      const clientId = req.params.clientId;
      if (!clientId || !sseHub.updateViewport(clientId, playerId, bounds)) {
        res.status(404).json({ error: 'Stream not found' });
        return;
      }

      res.status(204).end();
    })
    .all((_req, res) => {
      res.set('Allow', 'PUT').status(405).json({ error: 'Method not allowed' });
    });

  return router;
}
