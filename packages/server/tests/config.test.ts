import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseConfig } from '../src/config.ts';

describe('parseConfig', () => {
  it('requires COOKIE_SECRET in production and allows dev fallback', () => {
    assert.throws(() => parseConfig({ NODE_ENV: 'production' }), /COOKIE_SECRET/);
    assert.throws(
      () => parseConfig({ NODE_ENV: 'production', COOKIE_SECRET: '   ' }),
      /COOKIE_SECRET/,
    );

    const prod = parseConfig({ NODE_ENV: 'production', COOKIE_SECRET: 'prod-secret' });
    assert.equal(prod.cookieSecret, 'prod-secret');

    const dev = parseConfig({});
    assert.ok(dev.cookieSecret.length > 0);
    assert.equal(dev.sseBatchMs, 100);
    assert.equal(dev.sseMaxBufferBytes, 65_536);
    assert.equal(dev.otelExporterOtlpEndpoint, undefined);
  });

  it('normalizes whitespace/case and rejects invalid values', () => {
    const config = parseConfig({
      PORT: ' 8080 ',
      LOG_LEVEL: 'DEBUG',
      COOLDOWN_MS: '0',
      SSE_BATCH_MS: '0',
      SSE_MAX_BUFFER_BYTES: '131072',
      OTEL_EXPORTER_OTLP_ENDPOINT: ' http://otel-lgtm:4318 ',
    });

    assert.equal(config.port, 8080);
    assert.equal(config.logLevel, 'debug');
    assert.equal(config.cooldownMs, 0);
    assert.equal(config.sseBatchMs, 0);
    assert.equal(config.sseMaxBufferBytes, 131_072);
    assert.equal(config.otelExporterOtlpEndpoint, 'http://otel-lgtm:4318');
    assert.equal(
      parseConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: '   ' }).otelExporterOtlpEndpoint,
      undefined,
    );

    assert.throws(() => parseConfig({ PORT: '0' }), /PORT/);
    assert.throws(() => parseConfig({ PORT: '65536' }), /PORT/);
    assert.throws(() => parseConfig({ PORT: '3000abc' }), /PORT/);
    assert.throws(() => parseConfig({ PORT: '3000.5' }), /PORT/);
    assert.throws(() => parseConfig({ COOLDOWN_MS: '-1' }), /COOLDOWN_MS/);
    assert.throws(() => parseConfig({ SSE_BATCH_MS: '-1' }), /SSE_BATCH_MS/);
    assert.throws(() => parseConfig({ SSE_MAX_BUFFER_BYTES: '512' }), /SSE_MAX_BUFFER_BYTES/);
    assert.throws(() => parseConfig({ SHUTDOWN_TIMEOUT_MS: '0' }), /SHUTDOWN_TIMEOUT_MS/);
    assert.throws(() => parseConfig({ LOG_LEVEL: 'verbose' }), /LOG_LEVEL/);
  });
});
