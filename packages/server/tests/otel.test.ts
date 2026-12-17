import assert from 'node:assert/strict';
import { constants as perfConstants } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  DataPointType,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  OTEL_SCOPE_NAME,
  initTelemetry,
  isHealthProbeUrl,
  isSseStreamRequest,
  nowEpochMicros,
  recordBroadcastLatencyMs,
  recordCooldownRejection,
  recordHttpRequestFinished,
  recordHttpRequestStarted,
  recordPixelPlaced,
  recordRedisOperation,
  recordSseClientConnected,
  recordSseClientDisconnected,
  recordViewportChunksFetched,
} from '../src/otel.ts';
import { raceWithTimeout } from '../src/redis/client.ts';
import { parseRedisInfo } from '../src/redis/metrics.ts';
import { gcKindToLabel, startRuntimeMetrics } from '../src/runtime-metrics.ts';

describe('otel helpers', () => {
  it('identifies health and readiness probe URLs', () => {
    assert.equal(isHealthProbeUrl('/healthz'), true);
    assert.equal(isHealthProbeUrl('/healthz/'), true);
    assert.equal(isHealthProbeUrl('/readyz'), true);
    assert.equal(isHealthProbeUrl('/healthz?verbose=1'), true);
    assert.equal(isHealthProbeUrl('/readyz?check=redis'), true);

    assert.equal(isHealthProbeUrl('/api/pixels'), false);
    assert.equal(isHealthProbeUrl('/healthz/extra'), false);
    assert.equal(isHealthProbeUrl('/'), false);
    assert.equal(isHealthProbeUrl(undefined), false);
  });

  it('identifies SSE stream requests without matching viewport updates', () => {
    assert.equal(isSseStreamRequest('GET', '/api/stream'), true);
    assert.equal(isSseStreamRequest('GET', '/api/stream/'), true);
    assert.equal(isSseStreamRequest('GET', '/api/stream?minCx=0&maxCx=1'), true);
    assert.equal(isSseStreamRequest('GET', '/api/stream/?minCx=0&maxCx=1'), true);
    assert.equal(isSseStreamRequest('get', '/api/stream'), true);

    assert.equal(isSseStreamRequest('PUT', '/api/stream/abc/viewport'), false);
    assert.equal(isSseStreamRequest('POST', '/api/stream'), false);
    assert.equal(isSseStreamRequest('GET', '/api/pixels'), false);
    assert.equal(isSseStreamRequest(undefined, '/api/stream'), false);
  });

  it('returns fallback on raceWithTimeout and absorbs late rejections safely', async () => {
    assert.equal(await raceWithTimeout(Promise.resolve('PONG'), 50, null), 'PONG');
    assert.equal(await raceWithTimeout(Promise.reject(new Error('boom')), 50, null), null);

    let rejectLate: ((err: Error) => void) | undefined;
    const lateReject = new Promise<string>((_resolve, reject) => {
      rejectLate = reject;
    });
    const timedOut = await raceWithTimeout(lateReject, 10, null);
    assert.equal(timedOut, null);
    rejectLate?.(new Error('late rejection after timeout'));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it('parses Redis INFO output for memory, clients, and multi-db keyspace', () => {
    const sample = [
      '# Memory',
      'used_memory:1048576',
      'used_memory_human:1.00M',
      'maxmemory:536870912',
      '# Clients',
      'connected_clients:7',
      '# Keyspace',
      'db0:keys=120,expires=4,avg_ttl=4200',
      'db1:keys=5,expires=0,avg_ttl=0',
      '',
    ].join('\r\n');

    assert.deepEqual(parseRedisInfo(sample), {
      usedMemoryBytes: 1_048_576,
      maxMemoryBytes: 536_870_912,
      connectedClients: 7,
      totalKeys: 125,
    });

    assert.deepEqual(parseRedisInfo('# Empty\nmalformed-line\n'), {
      usedMemoryBytes: 0,
      maxMemoryBytes: 0,
      connectedClients: 0,
      totalKeys: 0,
    });
  });

  it('maps Node.js GC kind constants to stable labels', () => {
    assert.equal(gcKindToLabel(perfConstants.NODE_PERFORMANCE_GC_MINOR), 'minor');
    assert.equal(gcKindToLabel(perfConstants.NODE_PERFORMANCE_GC_MAJOR), 'major');
    assert.equal(gcKindToLabel(perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL), 'incremental');
    assert.equal(gcKindToLabel(perfConstants.NODE_PERFORMANCE_GC_WEAKCB), 'weakcb');
    assert.equal(gcKindToLabel(999), 'other');
    assert.equal(gcKindToLabel(undefined), 'other');
  });

  it('produces monotonic epoch microsecond timestamps', () => {
    const t1 = nowEpochMicros();
    const t2 = nowEpochMicros();
    const approxEpochUs = Date.now() * 1_000;

    assert.ok(Number.isSafeInteger(t1));
    assert.ok(t2 >= t1);
    assert.ok(Math.abs(t1 - approxEpochUs) < 5_000_000);
  });

  it('returns a disabled no-op handle when OTEL_EXPORTER_OTLP_ENDPOINT is unset', async () => {
    const handle = initTelemetry({
      otelServiceName: 'infinite-canvas-test',
      otelExporterOtlpEndpoint: undefined,
    });
    assert.equal(handle.enabled, false);
    await handle.shutdown();
  });

  it('records all 5 canvas metrics into the active MeterProvider', async () => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({
      exporter,
      exportIntervalMillis: 60_000,
    });
    const provider = new MeterProvider({ readers: [reader] });
    metrics.setGlobalMeterProvider(provider);

    try {
      recordPixelPlaced();
      recordPixelPlaced();
      recordCooldownRejection();
      recordSseClientConnected();
      recordSseClientConnected();
      recordSseClientConnected();
      recordSseClientDisconnected();
      recordBroadcastLatencyMs(12.5);
      recordBroadcastLatencyMs(-4);
      recordViewportChunksFetched(4);
      recordHttpRequestStarted();
      recordHttpRequestStarted();
      recordHttpRequestFinished();
      recordRedisOperation('pixel.write', 0.003, false);
      recordRedisOperation('pixel.write', 0.012, true);

      await provider.forceFlush();

      const metricMap = new Map<string, { type: DataPointType; value: unknown }>();
      for (const rm of exporter.getMetrics()) {
        for (const sm of rm.scopeMetrics) {
          for (const metric of sm.metrics) {
            const point = metric.dataPoints[0];
            assert.ok(point, `Expected data point for ${metric.descriptor.name}`);
            metricMap.set(metric.descriptor.name, {
              type: metric.dataPointType,
              value: point.value,
            });
          }
        }
      }

      assert.deepEqual(metricMap.get('canvas_pixels_placed_total'), {
        type: DataPointType.SUM,
        value: 2,
      });
      assert.deepEqual(metricMap.get('canvas_cooldown_rejections_total'), {
        type: DataPointType.SUM,
        value: 1,
      });
      assert.deepEqual(metricMap.get('canvas_active_sse_clients'), {
        type: DataPointType.SUM,
        value: 2,
      });
      assert.deepEqual(metricMap.get('http_server_active_requests'), {
        type: DataPointType.SUM,
        value: 1,
      });
      assert.deepEqual(metricMap.get('redis_operation_errors_total'), {
        type: DataPointType.SUM,
        value: 1,
      });

      const redisDuration = metricMap.get('redis_operation_duration');
      assert.ok(redisDuration);
      assert.equal(redisDuration.type, DataPointType.HISTOGRAM);
      assert.ok(
        typeof redisDuration.value === 'object' &&
          redisDuration.value !== null &&
          'count' in redisDuration.value &&
          'sum' in redisDuration.value,
      );
      assert.equal(redisDuration.value.count, 2);
      assert.ok(Math.abs(Number(redisDuration.value.sum) - 0.015) < 1e-9);

      const broadcast = metricMap.get('canvas_broadcast_latency_ms');
      assert.ok(broadcast);
      assert.equal(broadcast.type, DataPointType.HISTOGRAM);
      assert.ok(
        typeof broadcast.value === 'object' &&
          broadcast.value !== null &&
          'count' in broadcast.value &&
          'sum' in broadcast.value,
      );
      assert.equal(broadcast.value.count, 2);
      assert.equal(broadcast.value.sum, 12.5);

      const chunks = metricMap.get('canvas_viewport_chunks_fetched');
      assert.ok(chunks);
      assert.equal(chunks.type, DataPointType.HISTOGRAM);
      assert.ok(
        typeof chunks.value === 'object' &&
          chunks.value !== null &&
          'count' in chunks.value &&
          'sum' in chunks.value,
      );
      assert.equal(chunks.value.count, 1);
      assert.equal(chunks.value.sum, 4);
    } finally {
      await provider.shutdown();
      metrics.disable();
    }
  });

  it('collects Node.js runtime metrics via startRuntimeMetrics and cleans up on stop()', async () => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({
      exporter,
      exportIntervalMillis: 60_000,
    });
    const provider = new MeterProvider({ readers: [reader] });
    const collector = startRuntimeMetrics(OTEL_SCOPE_NAME, provider);

    try {
      await new Promise((resolve) => setTimeout(resolve, 35));
      await provider.forceFlush();

      const exported = new Map<
        string,
        Array<{ attributes: Record<string, unknown>; value: unknown }>
      >();
      for (const rm of exporter.getMetrics()) {
        for (const sm of rm.scopeMetrics) {
          for (const metric of sm.metrics) {
            exported.set(
              metric.descriptor.name,
              metric.dataPoints.map((dp) => ({
                attributes: dp.attributes,
                value: dp.value,
              })),
            );
          }
        }
      }

      const delayPoints = exported.get('nodejs_eventloop_delay') ?? [];
      assert.deepEqual(
        delayPoints.map((dp) => String(dp.attributes.stat)).toSorted((a, b) => a.localeCompare(b)),
        ['max', 'p50', 'p95', 'p99'],
      );
      for (const dp of delayPoints) {
        assert.ok(typeof dp.value === 'number' && dp.value >= 0);
      }

      const eluPoints = exported.get('nodejs_eventloop_utilization_ratio') ?? [];
      assert.equal(eluPoints.length, 1);
      assert.ok(
        typeof eluPoints[0]?.value === 'number' &&
          eluPoints[0].value >= 0 &&
          eluPoints[0].value <= 1,
      );

      const memPoints = exported.get('process_memory_usage') ?? [];
      assert.deepEqual(
        memPoints.map((dp) => String(dp.attributes.type)).toSorted((a, b) => a.localeCompare(b)),
        ['array_buffers', 'external', 'heap_limit', 'heap_total', 'heap_used', 'rss'],
      );
      const rssPoint = memPoints.find((dp) => dp.attributes.type === 'rss');
      assert.ok(typeof rssPoint?.value === 'number' && rssPoint.value > 0);

      const cpuPoints = exported.get('process_cpu_time') ?? [];
      assert.deepEqual(
        cpuPoints.map((dp) => String(dp.attributes.mode)).toSorted((a, b) => a.localeCompare(b)),
        ['system', 'user'],
      );

      const resourcePoints = exported.get('nodejs_active_resources') ?? [];
      assert.equal(resourcePoints.length, 1);
      assert.ok(typeof resourcePoints[0]?.value === 'number' && resourcePoints[0].value > 0);
    } finally {
      collector.stop();
      collector.stop();
      await provider.shutdown();
    }
  });
});
