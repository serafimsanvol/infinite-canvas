import { z } from 'zod';
import {
  CHUNK_COORD_MAX,
  CHUNK_COORD_MIN,
  INT32_MAX,
  INT32_MIN,
  MAX_CHUNKS_PER_REQUEST,
  PALETTE_SIZE,
} from './constants.ts';

export const int32Schema = z.number().int().min(INT32_MIN).max(INT32_MAX);
export const chunkCoordSchema = z.number().int().min(CHUNK_COORD_MIN).max(CHUNK_COORD_MAX);
export const colorSchema = z
  .number()
  .int()
  .min(0)
  .max(PALETTE_SIZE - 1);
export const chunkVersionSchema = z.number().int().min(1);

export const viewportBoundsSchema = z
  .object({
    minCx: chunkCoordSchema,
    maxCx: chunkCoordSchema,
    minCy: chunkCoordSchema,
    maxCy: chunkCoordSchema,
  })
  .superRefine((bounds, ctx) => {
    if (bounds.minCx > bounds.maxCx) {
      ctx.addIssue({
        code: 'custom',
        path: ['minCx'],
        message: 'minCx must be <= maxCx',
      });
      return;
    }
    if (bounds.minCy > bounds.maxCy) {
      ctx.addIssue({
        code: 'custom',
        path: ['minCy'],
        message: 'minCy must be <= maxCy',
      });
      return;
    }

    const width = bounds.maxCx - bounds.minCx + 1;
    const height = bounds.maxCy - bounds.minCy + 1;
    if (
      width > MAX_CHUNKS_PER_REQUEST ||
      height > MAX_CHUNKS_PER_REQUEST ||
      width * height > MAX_CHUNKS_PER_REQUEST
    ) {
      ctx.addIssue({
        code: 'custom',
        message: `Viewport exceeds maximum of ${MAX_CHUNKS_PER_REQUEST} chunks`,
      });
    }
  });

export type ViewportBounds = z.output<typeof viewportBoundsSchema>;

const chunkIdSchema = z.string().refine(
  (value) => {
    const parts = value.split(':');
    if (parts.length !== 2) {
      return false;
    }
    const [rawCx, rawCy] = parts;
    if (!rawCx || !rawCy) {
      return false;
    }
    const cx = chunkCoordSchema.safeParse(Number(rawCx));
    const cy = chunkCoordSchema.safeParse(Number(rawCy));
    return cx.success && cy.success && `${cx.data}:${cy.data}` === value;
  },
  { message: 'Invalid chunk coordinate key' },
);

export const knownChunksSchema = z
  .record(chunkIdSchema, chunkVersionSchema)
  .refine((known) => Object.keys(known).length <= MAX_CHUNKS_PER_REQUEST, {
    message: `known exceeds maximum of ${MAX_CHUNKS_PER_REQUEST} entries`,
  });

export type KnownChunkVersions = z.output<typeof knownChunksSchema>;

export const chunksQuerySchema = viewportBoundsSchema.and(
  z.object({
    known: knownChunksSchema.optional(),
  }),
);

export type ChunksQueryRequest = z.output<typeof chunksQuerySchema>;

export const chunkPayloadSchema = z.object({
  cx: chunkCoordSchema,
  cy: chunkCoordSchema,
  ver: chunkVersionSchema,
  data: z.string(),
});

export type ChunkPayload = z.output<typeof chunkPayloadSchema>;

export const chunksResponseSchema = z.object({
  chunks: z.array(chunkPayloadSchema),
});

export type ChunksResponse = z.output<typeof chunksResponseSchema>;

export const pixelWriteRequestSchema = z.object({
  x: int32Schema,
  y: int32Schema,
  color: colorSchema,
});

export type PixelWriteRequest = z.output<typeof pixelWriteRequestSchema>;

export const pixelWriteResponseSchema = z.object({
  ver: chunkVersionSchema,
  cooldownMs: z.number().int().min(0),
});

export type PixelWriteResponse = z.output<typeof pixelWriteResponseSchema>;

export const apiErrorResponseSchema = z.object({
  error: z.string(),
  retryAfterMs: z.number().finite().min(0).optional(),
});

export type ApiErrorResponse = z.output<typeof apiErrorResponseSchema>;

const queryIntSchema = z.string().trim().min(1).pipe(z.coerce.number());

export const streamQuerySchema = z
  .object({
    minCx: queryIntSchema,
    maxCx: queryIntSchema,
    minCy: queryIntSchema,
    maxCy: queryIntSchema,
  })
  .pipe(viewportBoundsSchema);

export const sseInitEventSchema = z.object({
  clientId: z.string().min(1),
  cooldownMs: z.number().int().min(0),
});

export type SseInitEvent = z.output<typeof sseInitEventSchema>;

export const ssePixelEventSchema = z.object({
  x: int32Schema,
  y: int32Schema,
  color: colorSchema,
  cx: chunkCoordSchema,
  cy: chunkCoordSchema,
  ver: chunkVersionSchema,
});

export type SsePixelEvent = z.output<typeof ssePixelEventSchema>;

export function parseSsePixelMessage(data: string): SsePixelEvent | null {
  const parts = data.split(',');
  if (parts.length !== 6) {
    return null;
  }
  const [rawX, rawY, rawColor, rawCx, rawCy, rawVer] = parts;
  if (!rawX || !rawY || !rawColor || !rawCx || !rawCy || !rawVer) {
    return null;
  }
  const parsed = ssePixelEventSchema.safeParse({
    x: Number(rawX),
    y: Number(rawY),
    color: Number(rawColor),
    cx: Number(rawCx),
    cy: Number(rawCy),
    ver: Number(rawVer),
  });
  return parsed.success ? parsed.data : null;
}

export function parseSsePixelBatch(data: string): SsePixelEvent[] {
  if (!data.includes('\n')) {
    const single = parseSsePixelMessage(data);
    return single ? [single] : [];
  }

  const events: SsePixelEvent[] = [];
  for (const line of data.split('\n')) {
    if (line.length === 0) {
      continue;
    }
    const parsed = parseSsePixelMessage(line);
    if (parsed) {
      events.push(parsed);
    }
  }
  return events;
}
