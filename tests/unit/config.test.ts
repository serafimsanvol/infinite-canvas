import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEV_COOKIE_SECRET, parseConfig } from '../../src/config.ts';

describe('parseConfig', () => {
  it('returns sensible defaults when environment variables are unset', () => {
    const config = parseConfig({});

    assert.deepEqual(config, {
      nodeEnv: 'development',
      host: '0.0.0.0',
      port: 3000,
      shutdownTimeoutMs: 10_000,
      logLevel: 'info',
      cooldownMs: 5_000,
      cookieSecret: DEV_COOKIE_SECRET,
      redisUrl: 'redis://localhost:6379',
      otelServiceName: 'infinite-canvas',
      otelExporterOtlpEndpoint: 'http://localhost:4318',
    });
  });

  it('parses custom environment overrides', () => {
    const config = parseConfig({
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: '8080',
      SHUTDOWN_TIMEOUT_MS: '15000',
      LOG_LEVEL: 'DEBUG',
      COOLDOWN_MS: '0',
      COOKIE_SECRET: 'super-secret-prod-key',
      REDIS_URL: 'redis://redis:6379/1',
      OTEL_SERVICE_NAME: 'canvas-prod',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel:4318',
    });

    assert.deepEqual(config, {
      nodeEnv: 'production',
      host: '127.0.0.1',
      port: 8080,
      shutdownTimeoutMs: 15_000,
      logLevel: 'debug',
      cooldownMs: 0,
      cookieSecret: 'super-secret-prod-key',
      redisUrl: 'redis://redis:6379/1',
      otelServiceName: 'canvas-prod',
      otelExporterOtlpEndpoint: 'http://otel:4318',
    });
  });

  it('fails fast in production when COOKIE_SECRET is missing or uses the dev default', () => {
    assert.throws(() => parseConfig({ NODE_ENV: 'production' }), /COOKIE_SECRET/);
    assert.throws(
      () => parseConfig({ NODE_ENV: 'production', COOKIE_SECRET: '   ' }),
      /COOKIE_SECRET/,
    );
    assert.throws(
      () => parseConfig({ NODE_ENV: 'production', COOKIE_SECRET: DEV_COOKIE_SECRET }),
      /COOKIE_SECRET/,
    );
  });

  it('rejects invalid numeric and log level values', () => {
    assert.throws(() => parseConfig({ PORT: '0' }), /PORT/);
    assert.throws(() => parseConfig({ PORT: '65536' }), /PORT/);
    assert.throws(() => parseConfig({ PORT: '3000abc' }), /PORT/);
    assert.throws(() => parseConfig({ PORT: '3000.5' }), /PORT/);
    assert.throws(() => parseConfig({ COOLDOWN_MS: '-1' }), /COOLDOWN_MS/);
    assert.throws(() => parseConfig({ SHUTDOWN_TIMEOUT_MS: '0' }), /SHUTDOWN_TIMEOUT_MS/);
    assert.throws(() => parseConfig({ LOG_LEVEL: 'verbose' }), /LOG_LEVEL/);
  });
});
