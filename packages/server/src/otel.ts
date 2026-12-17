import { hostname } from 'node:os';
import {
  SpanStatusCode,
  context,
  metrics,
  trace,
  type Attributes,
  type Counter,
  type Histogram,
  type MeterProvider,
  type Span,
  type Tracer,
  type UpDownCounter,
} from '@opentelemetry/api';
import { RPCType, getRPCMetadata } from '@opentelemetry/core';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { defaultResource, resourceFromAttributes } from '@opentelemetry/resources';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { ATTR_SERVICE_INSTANCE_ID, ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import type { AppConfig } from './config.ts';
import {
  startRedisMetrics,
  type RedisMetricsClients,
  type RedisMetricsHandle,
} from './redis/metrics.ts';
import { DURATION_SECONDS_BUCKETS, startRuntimeMetrics } from './runtime-metrics.ts';

export const OTEL_SCOPE_NAME = 'infinite-canvas';
const DEFAULT_METRIC_EXPORT_INTERVAL_MS = 10_000;

const HEALTH_PROBE_PATHS = new Set(['/healthz', '/readyz']);

function extractPathname(url: string | undefined): string {
  if (!url) {
    return '';
  }
  const queryIdx = url.indexOf('?');
  const pathname = queryIdx === -1 ? url : url.slice(0, queryIdx);
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

export function isHealthProbeUrl(url: string | undefined): boolean {
  return HEALTH_PROBE_PATHS.has(extractPathname(url));
}

export function isSseStreamRequest(method: string | undefined, url: string | undefined): boolean {
  return method?.toUpperCase() === 'GET' && extractPathname(url) === '/api/stream';
}

export function nowEpochMicros(): number {
  return Math.round((performance.timeOrigin + performance.now()) * 1_000);
}

export interface TelemetryHandle {
  readonly enabled: boolean;
  attachRedis(clients: RedisMetricsClients): void;
  shutdown(): Promise<void>;
}

export interface InitTelemetryOptions {
  exportIntervalMillis?: number;
}

export function initTelemetry(
  config: Pick<AppConfig, 'otelServiceName' | 'otelExporterOtlpEndpoint'>,
  options?: InitTelemetryOptions,
): TelemetryHandle {
  const endpoint = config.otelExporterOtlpEndpoint;
  if (!endpoint) {
    return {
      enabled: false,
      attachRedis(): void {
        // No-op when OTLP export is disabled.
      },
      async shutdown(): Promise<void> {
        // No-op when OTLP export is disabled.
      },
    };
  }

  const baseUrl = endpoint.replace(/\/+$/, '');
  const resource = defaultResource().merge(
    resourceFromAttributes({
      [ATTR_SERVICE_NAME]: config.otelServiceName,
      [ATTR_SERVICE_INSTANCE_ID]: hostname(),
    }),
  );

  const traceExporter = new OTLPTraceExporter({
    url: `${baseUrl}/v1/traces`,
  });

  const metricReader = new PeriodicExportingMetricReader({
    exporter: new OTLPMetricExporter({
      url: `${baseUrl}/v1/metrics`,
    }),
    exportIntervalMillis: options?.exportIntervalMillis ?? DEFAULT_METRIC_EXPORT_INTERVAL_MS,
  });

  const sdk = new NodeSDK({
    resource,
    traceExporter,
    metricReaders: [metricReader],
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (req) => isHealthProbeUrl(req.url),
      }),
    ],
  });

  sdk.start();
  const runtimeMetrics = startRuntimeMetrics(OTEL_SCOPE_NAME);
  let redisMetrics: RedisMetricsHandle | null = null;

  return {
    enabled: true,
    attachRedis(clients: RedisMetricsClients): void {
      redisMetrics?.stop();
      redisMetrics = startRedisMetrics(OTEL_SCOPE_NAME, clients);
    },
    async shutdown(): Promise<void> {
      try {
        await sdk.shutdown();
      } finally {
        runtimeMetrics.stop();
        redisMetrics?.stop();
        redisMetrics = null;
      }
    },
  };
}

export type RedisOperationName =
  | 'pixel.write'
  | 'chunks.mget_versions'
  | 'chunks.mget_data'
  | 'cooldown.claim'
  | 'cooldown.release';

const REDIS_SPAN_NAMES: Readonly<Record<RedisOperationName, string>> = {
  'pixel.write': 'redis.pixel.write',
  'chunks.mget_versions': 'redis.chunks.mget_versions',
  'chunks.mget_data': 'redis.chunks.mget_data',
  'cooldown.claim': 'cooldown.claim',
  'cooldown.release': 'cooldown.release',
};

interface ServerMetrics {
  pixelsPlaced: Counter;
  cooldownRejections: Counter;
  activeSseClients: UpDownCounter;
  sseSlowConsumerEvictions: Counter;
  broadcastLatencyMs: Histogram;
  viewportChunksFetched: Histogram;
  activeHttpRequests: UpDownCounter;
  redisOperationDuration: Histogram;
  redisOperationErrors: Counter;
}

let cachedMeterProvider: MeterProvider | null = null;
let cachedMetrics: ServerMetrics | null = null;

function getServerMetrics(): ServerMetrics {
  const provider = metrics.getMeterProvider();
  if (cachedMetrics && cachedMeterProvider === provider) {
    return cachedMetrics;
  }

  const meter = provider.getMeter(OTEL_SCOPE_NAME);
  cachedMeterProvider = provider;
  cachedMetrics = {
    pixelsPlaced: meter.createCounter('canvas_pixels_placed_total', {
      description: 'Total number of pixels successfully placed',
    }),
    cooldownRejections: meter.createCounter('canvas_cooldown_rejections_total', {
      description: 'Total number of pixel placements rejected due to active cooldown',
    }),
    activeSseClients: meter.createUpDownCounter('canvas_active_sse_clients', {
      description: 'Current number of active SSE client connections',
    }),
    sseSlowConsumerEvictions: meter.createCounter('canvas_sse_slow_consumer_evictions_total', {
      description: 'Total SSE clients disconnected due to socket backpressure',
    }),
    broadcastLatencyMs: meter.createHistogram('canvas_broadcast_latency_ms', {
      description: 'Latency from pixel placement to SSE broadcast flush',
      unit: 'ms',
    }),
    viewportChunksFetched: meter.createHistogram('canvas_viewport_chunks_fetched', {
      description: 'Number of chunks fetched per viewport query',
    }),
    activeHttpRequests: meter.createUpDownCounter('http_server_active_requests', {
      description: 'Current number of active in-flight HTTP requests (excluding SSE streams)',
    }),
    redisOperationDuration: meter.createHistogram('redis_operation_duration', {
      description: 'Duration of Redis operations in seconds',
      unit: 's',
      advice: { explicitBucketBoundaries: DURATION_SECONDS_BUCKETS },
    }),
    redisOperationErrors: meter.createCounter('redis_operation_errors_total', {
      description: 'Total number of failed Redis operations',
    }),
  };

  return cachedMetrics;
}

export function recordPixelPlaced(): void {
  getServerMetrics().pixelsPlaced.add(1);
}

export function recordCooldownRejection(): void {
  getServerMetrics().cooldownRejections.add(1);
}

export function recordSseClientConnected(): void {
  getServerMetrics().activeSseClients.add(1);
}

export function recordSseClientDisconnected(count = 1): void {
  if (count > 0) {
    getServerMetrics().activeSseClients.add(-count);
  }
}

export function recordSseSlowConsumerEvicted(): void {
  getServerMetrics().sseSlowConsumerEvictions.add(1);
}

export function recordBroadcastLatencyMs(latencyMs: number): void {
  getServerMetrics().broadcastLatencyMs.record(Math.max(0, latencyMs));
}

export function recordViewportChunksFetched(count: number): void {
  getServerMetrics().viewportChunksFetched.record(count);
}

export function recordHttpRequestStarted(): void {
  getServerMetrics().activeHttpRequests.add(1);
}

export function recordHttpRequestFinished(): void {
  getServerMetrics().activeHttpRequests.add(-1);
}

export function recordRedisOperation(
  operation: RedisOperationName,
  durationSeconds: number,
  failed: boolean,
): void {
  const m = getServerMetrics();
  m.redisOperationDuration.record(Math.max(0, durationSeconds), { operation });
  if (failed) {
    m.redisOperationErrors.add(1, { operation });
  }
}

export function getTracer(): Tracer {
  return trace.getTracer(OTEL_SCOPE_NAME);
}

export interface HttpRouteRequest {
  readonly method: string;
  readonly baseUrl: string;
  readonly route?: unknown;
}

export function tagActiveHttpRoute(req: HttpRouteRequest): void {
  const routePath =
    typeof req.route === 'object' &&
    req.route !== null &&
    'path' in req.route &&
    typeof req.route.path === 'string'
      ? req.route.path
      : '';
  const route = `${req.baseUrl}${routePath === '/' ? '' : routePath}`;
  if (!route) {
    return;
  }

  const rpcMetadata = getRPCMetadata(context.active());
  if (rpcMetadata?.type === RPCType.HTTP) {
    rpcMetadata.route = route;
  }

  const span = trace.getActiveSpan();
  if (span) {
    span.setAttribute('http.route', route);
    span.updateName(`${req.method} ${route}`);
  }
}

async function withSpan<T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return getTracer().startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (err: unknown) {
      if (err instanceof Error) {
        span.recordException(err);
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      } else {
        span.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
      }
      throw err;
    } finally {
      span.end();
    }
  });
}

export async function withRedisSpan<T>(
  operation: RedisOperationName,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const startMs = performance.now();
  let failed = false;
  try {
    return await withSpan(REDIS_SPAN_NAMES[operation], attributes, fn);
  } catch (err: unknown) {
    failed = true;
    throw err;
  } finally {
    recordRedisOperation(operation, (performance.now() - startMs) / 1_000, failed);
  }
}
