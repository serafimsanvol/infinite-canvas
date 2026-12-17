import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSsePixelMessage } from '@infinite-canvas/shared';
import { Redis } from 'ioredis';
import pino from 'pino';
import { z } from 'zod';
import { createApp } from '../../packages/server/src/app.ts';
import { parseConfig } from '../../packages/server/src/config.ts';
import { SSE_RETRY_MAX_MS, SSE_RETRY_MIN_MS } from '../../packages/server/src/constants.ts';
import { createSseHub } from '../../packages/server/src/realtime/sse.ts';
import {
  TEST_REDIS_URL,
  createTestHarness,
  extractCookiePair,
  openSseClient,
  type TestHarness,
} from './helpers.ts';

const SERVER_ENTRY = fileURLToPath(new URL('../../packages/server/src/server.ts', import.meta.url));

const otlpTracesPayloadSchema = z.object({
  resourceSpans: z
    .array(
      z.object({
        scopeSpans: z
          .array(
            z.object({
              spans: z
                .array(
                  z.object({
                    name: z.string(),
                    events: z.array(z.object({ name: z.string() })).optional(),
                  }),
                )
                .optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});

const otlpMetricsPayloadSchema = z.object({
  resourceMetrics: z
    .array(
      z.object({
        scopeMetrics: z
          .array(
            z.object({
              metrics: z
                .array(
                  z.object({
                    name: z.string(),
                    histogram: z
                      .object({
                        dataPoints: z.array(
                          z.object({
                            count: z.union([z.number(), z.string()]).optional(),
                            attributes: z
                              .array(
                                z.object({
                                  key: z.string(),
                                  value: z.object({
                                    stringValue: z.string().optional(),
                                  }),
                                }),
                              )
                              .optional(),
                          }),
                        ),
                      })
                      .optional(),
                  }),
                )
                .optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});

async function getUnusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr !== 'object') {
        server.close(() => reject(new Error('Failed to obtain ephemeral port')));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(port);
      });
    });
  });
}

async function waitForReady(baseUrl: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  const attempt = async (): Promise<void> => {
    try {
      const res = await fetch(`${baseUrl}/readyz`);
      if (res.status === 200) {
        return;
      }
    } catch {
      // Server not listening yet.
    }
    if (Date.now() >= deadline) {
      throw new Error(`Server at ${baseUrl} did not become ready within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    return attempt();
  };

  return attempt();
}

describe('Health probes, readiness, OTel export & graceful shutdown (integration)', () => {
  let harness: TestHarness;

  before(async () => {
    harness = await createTestHarness({ cooldownMs: 5_000, readyPingTimeoutMs: 200 });
  });

  after(async () => {
    await harness.close();
  });

  it('serves /healthz and /readyz, flips /readyz to 503 when shutting down, and enforces GET', async () => {
    const healthRes = await fetch(`${harness.baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await healthRes.json(), { status: 'ok' });

    const readyRes = await fetch(`${harness.baseUrl}/readyz`);
    assert.equal(readyRes.status, 200);
    assert.equal(readyRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await readyRes.json(), { status: 'ok' });

    const healthPost = await fetch(`${harness.baseUrl}/healthz`, { method: 'POST' });
    assert.equal(healthPost.status, 405);
    assert.equal(healthPost.headers.get('allow'), 'GET');

    const readyPost = await fetch(`${harness.baseUrl}/readyz`, { method: 'POST' });
    assert.equal(readyPost.status, 405);
    assert.equal(readyPost.headers.get('allow'), 'GET');

    harness.setShuttingDown(true);
    try {
      const livenessWhileDraining = await fetch(`${harness.baseUrl}/healthz`);
      assert.equal(livenessWhileDraining.status, 200);

      const readinessWhileDraining = await fetch(`${harness.baseUrl}/readyz`);
      assert.equal(readinessWhileDraining.status, 503);
      assert.deepEqual(await readinessWhileDraining.json(), {
        status: 'not_ready',
        reason: 'shutting_down',
      });
    } finally {
      harness.setShuttingDown(false);
    }
  });

  it('returns 503 from /readyz within timeout when Redis is unreachable while /healthz stays 200', async () => {
    const unusedRedisPort = await getUnusedPort();
    const brokenRedis = new Redis(`redis://127.0.0.1:${unusedRedisPort}`, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
    });
    brokenRedis.on('error', () => {
      // Expected connection error to unused port.
    });

    const logger = pino({ enabled: false });
    const config = parseConfig({
      NODE_ENV: 'test',
      REDIS_URL: `redis://127.0.0.1:${unusedRedisPort}`,
      COOKIE_SECRET: 'test-secret',
    });
    const sseHub = createSseHub({ keepaliveMs: 0 });
    const app = createApp({
      config,
      logger,
      redis: brokenRedis,
      sseHub,
      readyPingTimeoutMs: 150,
    });

    const server = await new Promise<http.Server>((resolve) => {
      const started = app.listen(0, '127.0.0.1', () => resolve(started));
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const healthRes = await fetch(`${baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);

      const startMs = performance.now();
      const readyRes = await fetch(`${baseUrl}/readyz`);
      const elapsedMs = performance.now() - startMs;

      assert.equal(readyRes.status, 503);
      assert.deepEqual(await readyRes.json(), {
        status: 'not_ready',
        reason: 'redis_unavailable',
      });
      assert.ok(elapsedMs < 500, `Expected /readyz timeout <500ms, got ${elapsedMs}ms`);
    } finally {
      sseHub.closeAll();
      brokenRedis.disconnect();
      server.closeIdleConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('exports OTLP traces & metrics, correlates log trace_id, and shuts down cleanly on SIGINT in <2s', async () => {
    await harness.flushRedis();

    const traceBatches: string[] = [];
    const metricBatches: string[] = [];

    const otlpCollector = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (req.url === '/v1/traces') {
          traceBatches.push(body);
        } else if (req.url === '/v1/metrics') {
          metricBatches.push(body);
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });

    await new Promise<void>((resolve) => otlpCollector.listen(0, '127.0.0.1', () => resolve()));
    const otlpAddr = otlpCollector.address();
    assert.ok(otlpAddr && typeof otlpAddr === 'object');
    const otlpEndpoint = `http://127.0.0.1:${otlpAddr.port}`;

    const serverPort = await getUnusedPort();
    const baseUrl = `http://127.0.0.1:${serverPort}`;

    const stdoutLines: string[] = [];
    let stderrOutput = '';

    const child = spawn(process.execPath, [SERVER_ENTRY], {
      env: {
        ...process.env,
        NODE_ENV: 'development',
        HOST: '127.0.0.1',
        PORT: String(serverPort),
        REDIS_URL: TEST_REDIS_URL,
        COOLDOWN_MS: '5000',
        SHUTDOWN_TIMEOUT_MS: '10000',
        LOG_LEVEL: 'info',
        OTEL_SERVICE_NAME: 'infinite-canvas-test',
        OTEL_EXPORTER_OTLP_ENDPOINT: otlpEndpoint,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuffer = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
      const lines = stdoutBuffer.split('\n');
      stdoutBuffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim().length > 0) {
          stdoutLines.push(line);
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrOutput += chunk.toString('utf8');
    });

    try {
      await waitForReady(baseUrl);

      const healthRes = await fetch(`${baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);

      const sseClient = await openSseClient(
        `${baseUrl}/api/stream?minCx=0&maxCx=0&minCy=0&maxCy=0`,
      );

      // 1. Place a pixel (200) -> triggers spans, canvas_pixels_placed_total, and SSE broadcast latency.
      const paintRes = await fetch(`${baseUrl}/api/pixels`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ x: 7, y: 8, color: 3 }),
      });
      assert.equal(paintRes.status, 200);
      const cookie = extractCookiePair(paintRes);

      const pixelFrame = await sseClient.nextFrame();
      assert.ok(pixelFrame && pixelFrame.startsWith('data: '));
      assert.deepEqual(parseSsePixelMessage(pixelFrame.slice('data: '.length)), {
        x: 7,
        y: 8,
        color: 3,
        cx: 0,
        cy: 0,
        ver: 1,
      });

      // 2. Trigger cooldown rejection (429) -> increments canvas_cooldown_rejections_total.
      const cooldownRes = await fetch(`${baseUrl}/api/pixels`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ x: 8, y: 8, color: 4 }),
      });
      assert.equal(cooldownRes.status, 429);

      // 3. Query chunks -> triggers QUERY /api/chunks spans + canvas_viewport_chunks_fetched.
      const chunksRes = await fetch(`${baseUrl}/api/chunks`, {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 }),
      });
      assert.equal(chunksRes.status, 200);

      // 4. Send SIGINT while SSE stream is open; verify retry jitter frame + clean exit <2s.
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => {
          child.once('exit', (code, signal) => resolve({ code, signal }));
        },
      );

      const shutdownStartMs = performance.now();
      child.kill('SIGINT');

      const retryFrame = await sseClient.nextFrame();
      assert.ok(retryFrame, 'Expected retry frame before SSE shutdown');
      const retryMatch = /^retry: (\d+)$/.exec(retryFrame);
      assert.ok(retryMatch, `Unexpected shutdown frame: ${retryFrame}`);
      const retryMs = Number(retryMatch[1]);
      assert.ok(
        retryMs >= SSE_RETRY_MIN_MS && retryMs <= SSE_RETRY_MAX_MS,
        `retry jitter ${retryMs} out of range`,
      );
      assert.equal(await sseClient.nextFrame(), null, 'Expected SSE stream EOF on shutdown');
      await sseClient.close();

      const { code, signal } = await exitPromise;
      const shutdownElapsedMs = performance.now() - shutdownStartMs;
      assert.equal(signal, null, `Unexpected signal exit; stderr: ${stderrOutput}`);
      assert.equal(code, 0, `Expected exit code 0, got ${code}; stderr: ${stderrOutput}`);
      assert.ok(
        shutdownElapsedMs < 2_000,
        `Expected graceful shutdown <2000ms, took ${Math.round(shutdownElapsedMs)}ms`,
      );

      // 5. Verify exported OTLP traces.
      assert.ok(traceBatches.length > 0, 'Expected at least one OTLP trace batch');
      const spanNames = new Set<string>();
      const spanEvents = new Set<string>();
      for (const raw of traceBatches) {
        const payload = otlpTracesPayloadSchema.parse(JSON.parse(raw));
        for (const rs of payload.resourceSpans ?? []) {
          for (const ss of rs.scopeSpans ?? []) {
            for (const span of ss.spans ?? []) {
              spanNames.add(span.name);
              for (const ev of span.events ?? []) {
                spanEvents.add(ev.name);
              }
            }
          }
        }
      }

      assert.ok(
        spanNames.has('POST /api/pixels'),
        `Missing POST /api/pixels span: ${[...spanNames].join(', ')}`,
      );
      assert.ok(
        spanNames.has('cooldown.claim'),
        `Missing cooldown.claim span: ${[...spanNames].join(', ')}`,
      );
      assert.ok(
        spanNames.has('redis.pixel.write'),
        `Missing redis.pixel.write span: ${[...spanNames].join(', ')}`,
      );
      assert.ok(
        spanEvents.has('redis.publish'),
        `Missing redis.publish span event: ${[...spanEvents].join(', ')}`,
      );
      assert.ok(
        spanNames.has('QUERY /api/chunks'),
        `Missing QUERY /api/chunks span: ${[...spanNames].join(', ')}`,
      );
      assert.ok(spanNames.has('redis.chunks.mget_versions'));
      assert.ok(spanNames.has('redis.chunks.mget_data'));
      assert.equal(spanNames.has('GET /healthz'), false);
      assert.equal(spanNames.has('GET /readyz'), false);

      // 6. Verify all exported OTLP metrics (canvas, HTTP RED, Node.js runtime, Redis).
      assert.ok(metricBatches.length > 0, 'Expected at least one OTLP metric batch');
      const metricNames = new Set<string>();
      const httpRoutesOnDuration = new Set<string>();
      let broadcastSampleCount = 0;
      for (const raw of metricBatches) {
        const payload = otlpMetricsPayloadSchema.parse(JSON.parse(raw));
        for (const rm of payload.resourceMetrics ?? []) {
          for (const sm of rm.scopeMetrics ?? []) {
            for (const metric of sm.metrics ?? []) {
              metricNames.add(metric.name);
              if (metric.name === 'canvas_broadcast_latency_ms' && metric.histogram) {
                for (const dp of metric.histogram.dataPoints) {
                  broadcastSampleCount += Number(dp.count ?? 0);
                }
              }
              if (metric.name === 'http.server.request.duration' && metric.histogram) {
                for (const dp of metric.histogram.dataPoints) {
                  for (const attr of dp.attributes ?? []) {
                    if (attr.key === 'http.route' && attr.value.stringValue) {
                      httpRoutesOnDuration.add(attr.value.stringValue);
                    }
                  }
                }
              }
            }
          }
        }
      }

      for (const expected of [
        'canvas_pixels_placed_total',
        'canvas_cooldown_rejections_total',
        'canvas_active_sse_clients',
        'canvas_broadcast_latency_ms',
        'canvas_viewport_chunks_fetched',
        'http.server.request.duration',
        'http_server_active_requests',
        'nodejs_eventloop_delay',
        'nodejs_eventloop_utilization_ratio',
        'process_memory_usage',
        'process_cpu_time',
        'nodejs_active_resources',
        'redis_operation_duration',
        'redis_connection_ready',
        'redis_memory_used',
        'redis_memory_max',
        'redis_connected_clients',
        'redis_keys',
      ]) {
        assert.ok(
          metricNames.has(expected),
          `Missing exported metric ${expected}; got: ${[...metricNames].join(', ')}`,
        );
      }
      assert.ok(
        httpRoutesOnDuration.has('/api/pixels') && httpRoutesOnDuration.has('/api/chunks'),
        `Expected http.route on http.server.request.duration; got: ${[...httpRoutesOnDuration].join(', ')}`,
      );
      assert.ok(
        broadcastSampleCount >= 1,
        `Expected >=1 canvas_broadcast_latency_ms sample, got ${broadcastSampleCount}`,
      );

      // 7. Verify Pino structured logs include trace_id/span_id and exclude health probes.
      const httpLogs = stdoutLines
        .map((line) => {
          try {
            const parsed: unknown = JSON.parse(line);
            return typeof parsed === 'object' && parsed !== null ? parsed : null;
          } catch {
            return null;
          }
        })
        .filter((entry): entry is Record<string, unknown> => entry !== null)
        .filter((entry) => entry.msg === 'HTTP request');

      assert.ok(httpLogs.length >= 2, 'Expected HTTP request logs');
      assert.ok(
        httpLogs.some(
          (entry) =>
            entry.url === '/api/pixels' &&
            typeof entry.trace_id === 'string' &&
            entry.trace_id.length === 32 &&
            typeof entry.span_id === 'string' &&
            entry.span_id.length === 16,
        ),
        'Expected POST /api/pixels log entry with valid trace_id and span_id',
      );
      assert.equal(
        httpLogs.some((entry) => entry.url === '/healthz' || entry.url === '/readyz'),
        false,
        'Expected /healthz and /readyz to be excluded from HTTP request logs',
      );
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
      otlpCollector.closeIdleConnections();
      await new Promise<void>((resolve) => otlpCollector.close(() => resolve()));
    }
  });
});
