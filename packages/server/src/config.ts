import { z } from 'zod';
import { SSE_BATCH_MS, SSE_MAX_BUFFER_BYTES } from './constants.ts';

const logLevelSchema = z.enum(['debug', 'info', 'warn', 'error']);

const envSchema = z
  .object({
    NODE_ENV: z.string().default('development'),
    HOST: z.string().default('0.0.0.0'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1).max(300_000).default(10_000),
    LOG_LEVEL: z
      .string()
      .transform((val) => val.toLowerCase())
      .pipe(logLevelSchema)
      .default('info'),
    COOLDOWN_MS: z.coerce.number().int().min(0).max(86_400_000).default(5_000),
    SSE_BATCH_MS: z.coerce.number().int().min(0).max(5_000).default(SSE_BATCH_MS),
    SSE_MAX_BUFFER_BYTES: z.coerce
      .number()
      .int()
      .min(1_024)
      .max(16 * 1024 * 1024)
      .default(SSE_MAX_BUFFER_BYTES),
    COOKIE_SECRET: z.string().optional(),
    REDIS_URL: z.string().default('redis://localhost:6379'),
    OTEL_SERVICE_NAME: z.string().default('infinite-canvas'),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === 'production' && !data.COOKIE_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['COOKIE_SECRET'],
        message: 'COOKIE_SECRET is required when NODE_ENV=production',
      });
    }
  })
  .transform((data) => ({
    nodeEnv: data.NODE_ENV,
    host: data.HOST,
    port: data.PORT,
    shutdownTimeoutMs: data.SHUTDOWN_TIMEOUT_MS,
    logLevel: data.LOG_LEVEL,
    cooldownMs: data.COOLDOWN_MS,
    sseBatchMs: data.SSE_BATCH_MS,
    sseMaxBufferBytes: data.SSE_MAX_BUFFER_BYTES,
    cookieSecret: data.COOKIE_SECRET ?? 'dev-insecure-cookie-secret-change-me',
    redisUrl: data.REDIS_URL,
    otelServiceName: data.OTEL_SERVICE_NAME,
    otelExporterOtlpEndpoint: data.OTEL_EXPORTER_OTLP_ENDPOINT,
  }));

export type LogLevel = z.output<typeof logLevelSchema>;
export type AppConfig = z.output<typeof envSchema>;

export function parseConfig(env: NodeJS.ProcessEnv): AppConfig {
  const normalized = Object.fromEntries(
    Object.entries(env).map(([key, value]) => [key, value?.trim() || undefined]),
  );

  return envSchema.parse(normalized);
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

export function loadConfig(): AppConfig {
  try {
    process.loadEnvFile();
  } catch (err: unknown) {
    if (!isEnoent(err)) {
      throw err;
    }
  }

  return parseConfig(process.env);
}
