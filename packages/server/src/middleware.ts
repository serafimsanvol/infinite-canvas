import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { MAX_JSON_BODY_BYTES } from '@infinite-canvas/shared';
import type { Logger } from './logger.ts';
import {
  isHealthProbeUrl,
  isSseStreamRequest,
  recordHttpRequestFinished,
  recordHttpRequestStarted,
} from './otel.ts';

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

export function methodNotAllowed(allow: string): RequestHandler {
  return (_req, res) => {
    res.set('Allow', allow).status(405).json({ error: 'Method not allowed' });
  };
}

export function createRequestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    if (isHealthProbeUrl(req.originalUrl)) {
      next();
      return;
    }

    const trackActive = !isSseStreamRequest(req.method, req.originalUrl);
    let activeDone = false;
    const markActiveDone = (): void => {
      if (!trackActive || activeDone) {
        return;
      }
      activeDone = true;
      recordHttpRequestFinished();
    };
    if (trackActive) {
      recordHttpRequestStarted();
    }

    const startNs = process.hrtime.bigint();
    res.on('finish', () => {
      markActiveDone();
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      logger.info(
        {
          method: req.method,
          url: req.originalUrl,
          statusCode: res.statusCode,
          durationMs: Math.round(durationMs * 100) / 100,
        },
        'HTTP request',
      );
    });
    res.on('close', markActiveDone);
    next();
  };
}

export function createErrorHandler(logger: Logger): ErrorRequestHandler {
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
