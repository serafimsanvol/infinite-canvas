export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface AppConfig {
  nodeEnv: string;
  host: string;
  port: number;
  shutdownTimeoutMs: number;
  logLevel: LogLevel;
  cooldownMs: number;
  cookieSecret: string;
  redisUrl: string;
  otelServiceName: string;
  otelExporterOtlpEndpoint: string;
}

export const DEV_COOKIE_SECRET = 'dev-insecure-cookie-secret-change-me';

const INTEGER_PATTERN = /^-?\d+$/;

function parseIntegerEnv(
  name: string,
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }

  const trimmed = raw.trim();
  if (!INTEGER_PATTERN.test(trimmed)) {
    throw new Error(`Invalid ${name}: expected an integer, got "${raw}"`);
  }

  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}: expected integer in [${min}, ${max}], got "${raw}"`);
  }

  return value;
}

function parseLogLevel(raw: string | undefined): LogLevel {
  if (raw === undefined || raw.trim() === '') {
    return 'info';
  }

  switch (raw.trim().toLowerCase()) {
    case 'debug':
      return 'debug';
    case 'info':
      return 'info';
    case 'warn':
      return 'warn';
    case 'error':
      return 'error';
    default:
      throw new Error(`Invalid LOG_LEVEL: expected debug|info|warn|error, got "${raw}"`);
  }
}

function parseNonEmptyString(raw: string | undefined, defaultValue: string): string {
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  return raw.trim();
}

export function parseConfig(env: NodeJS.ProcessEnv): AppConfig {
  const nodeEnv = parseNonEmptyString(env['NODE_ENV'], 'development');
  const rawCookieSecret = env['COOKIE_SECRET']?.trim();

  if (nodeEnv === 'production') {
    if (!rawCookieSecret || rawCookieSecret === DEV_COOKIE_SECRET) {
      throw new Error('COOKIE_SECRET must be set to a non-default value when NODE_ENV=production');
    }
  }

  return {
    nodeEnv,
    host: parseNonEmptyString(env['HOST'], '0.0.0.0'),
    port: parseIntegerEnv('PORT', env['PORT'], 3000, 1, 65_535),
    shutdownTimeoutMs: parseIntegerEnv(
      'SHUTDOWN_TIMEOUT_MS',
      env['SHUTDOWN_TIMEOUT_MS'],
      10_000,
      1,
      300_000,
    ),
    logLevel: parseLogLevel(env['LOG_LEVEL']),
    cooldownMs: parseIntegerEnv('COOLDOWN_MS', env['COOLDOWN_MS'], 5_000, 0, 86_400_000),
    cookieSecret: rawCookieSecret || DEV_COOKIE_SECRET,
    redisUrl: parseNonEmptyString(env['REDIS_URL'], 'redis://localhost:6379'),
    otelServiceName: parseNonEmptyString(env['OTEL_SERVICE_NAME'], 'infinite-canvas'),
    otelExporterOtlpEndpoint: parseNonEmptyString(
      env['OTEL_EXPORTER_OTLP_ENDPOINT'],
      'http://localhost:4318',
    ),
  };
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
