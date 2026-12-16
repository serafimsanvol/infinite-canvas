import assert from 'node:assert/strict';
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
  initTelemetry,
  isHealthProbeUrl,
  nowEpochMicros,
  recordBroadcastLatencyMs,
  recordCooldownRejection,
  recordPixelPlaced,
  recordSseClientConnected,
  recordSseClientDisconnected,
  recordViewportChunksFetched,
} from '../src/otel.ts';

describe('otel helpers', () => {
  it('identifies health and readiness probe URLs', () => {
    assert.equal(isHealthProbeUrl('/healthz'), true);
    assert.equal(isHealthProbeUrl('/readyz'), true);
    assert.equal(isHealthProbeUrl('/healthz?verbose=1'), true);
    assert.equal(isHealthProbeUrl('/readyz?check=redis'), true);

    assert.equal(isHealthProbeUrl('/api/pixels'), false);
    assert.equal(isHealthProbeUrl('/healthz/extra'), false);
    assert.equal(isHealthProbeUrl('/'), false);
    assert.equal(isHealthProbeUrl(undefined), false);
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
});
