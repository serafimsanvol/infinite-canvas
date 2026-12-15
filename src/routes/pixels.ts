import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { AppConfig } from '../config.ts';
import { writePixel } from '../redis/chunks.ts';
import { colorSchema, int32Schema } from '../redis/coords.ts';
import { HttpError, readJsonBody, sendJson } from './http.ts';

const pixelBodySchema = z.object({
  x: int32Schema,
  y: int32Schema,
  color: colorSchema,
});

export async function handlePostPixel(
  req: IncomingMessage,
  res: ServerResponse,
  redis: Redis,
  config: AppConfig,
): Promise<void> {
  const body = await readJsonBody(req);
  const parsed = pixelBodySchema.safeParse(body);

  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    throw new HttpError(400, `${field}${issue?.message ?? 'Invalid pixel payload'}`);
  }

  const { x, y, color } = parsed.data;
  const { ver } = await writePixel(redis, x, y, color);
  sendJson(res, 200, { ver, cooldownMs: config.cooldownMs });
}
