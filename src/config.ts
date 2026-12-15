import { z } from 'zod';

export const DEV_COOKIE_SECRET = 'dev-insecure-cookie-secret-change-me';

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
    COOKIE_SECRET: z.string().default(DEV_COOKIE_SECRET),
    REDIS_URL: z.string().default('redis://localhost:6379'),
    OTEL_SERVICE_NAME: z.string().default('infinite-canvas'),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.string().default('http://localhost:4318'),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === 'production' && data.COOKIE_SECRET === DEV_COOKIE_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['COOKIE_SECRET'],
        message: 'COOKIE_SECRET must be set to a non-default value when NODE_ENV=production',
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
    cookieSecret: data.COOKIE_SECRET,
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
