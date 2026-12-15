import type { ServerResponse } from 'node:http';
import type { Redis } from 'ioredis';
import { readChunks } from '../redis/chunks.ts';
import { viewportBoundsSchema } from '../redis/coords.ts';
import { HttpError, sendJson } from './http.ts';

const INTEGER_PATTERN = /^-?\d+$/;

function parseQueryInt(params: URLSearchParams, name: string): number {
  const raw = params.get(name);
  if (raw === null || !INTEGER_PATTERN.test(raw)) {
    throw new HttpError(400, `Invalid or missing integer query parameter: ${name}`);
  }
  return Number(raw);
}

export async function handleGetChunks(res: ServerResponse, url: URL, redis: Redis): Promise<void> {
  const parsed = viewportBoundsSchema.safeParse({
    minCx: parseQueryInt(url.searchParams, 'minCx'),
    maxCx: parseQueryInt(url.searchParams, 'maxCx'),
    minCy: parseQueryInt(url.searchParams, 'minCy'),
    maxCy: parseQueryInt(url.searchParams, 'maxCy'),
  });

  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    throw new HttpError(400, `${field}${issue?.message ?? 'Invalid viewport bounds'}`);
  }

  const { minCx, maxCx, minCy, maxCy } = parsed.data;
  const chunks = await readChunks(redis, minCx, maxCx, minCy, maxCy);
  sendJson(res, 200, { chunks });
}
