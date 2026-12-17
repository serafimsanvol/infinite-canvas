import {
  SpanStatusCode,
  context,
  createContextKey,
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
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { defaultResource, resourceFromAttributes } from '@opentelemetry/resources';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import type { AppConfig } from './config.ts';
import { DURATION_SECONDS_BUCKETS, startRuntimeMetrics } from './runtime-metrics.ts';

export const OTEL_SCOPE_NAME = 'infinite-canvas';
const DEFAULT_METRIC_EXPORT_INTERVAL_MS = 10_000;
const RPC_METADATA_KEY = createContextKey('OpenTelemetry SDK Context Key RPC_METADATA');

const HEALTH_PROBE_PATHS = new Set(['/healthz', '/readyz']);

function extractPathname(url: string | undefined): string {
  if (!url) {
    return '';
  }
  const queryIdx = url.indexOf('?');
  return queryIdx === -1 ? url : url.slice(0, queryIdx);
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
      async shutdown(): Promise<void> {
        // No-op when OTLP export is disabled.
      },
    };
  }

  const baseUrl = endpoint.replace(/\/+$/, '');
  const resource = defaultResource().merge(
    resourceFromAttributes({
      [ATTR_SERVICE_NAME]: config.otelServiceName,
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

  return {
    enabled: true,
    async shutdown(): Promise<void> {
      try {
        await sdk.shutdown();
      } finally {
        runtimeMetrics.stop();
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

interface CanvasMetrics {
  pixelsPlaced: Counter;
  cooldownRejections: Counter;
  activeSseClients: UpDownCounter;
  broadcastLatencyMs: Histogram;
  viewportChunksFetched: Histogram;
  activeHttpRequests: UpDownCounter;
  redisOperationDuration: Histogram;
  redisOperationErrors: Counter;
}

let cachedMeterProvider: MeterProvider | null = null;
let cachedMetrics: CanvasMetrics | null = null;

function getCanvasMetrics(): CanvasMetrics {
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
  getCanvasMetrics().pixelsPlaced.add(1);
}

export function recordCooldownRejection(): void {
  getCanvasMetrics().cooldownRejections.add(1);
}

export function recordSseClientConnected(): void {
  getCanvasMetrics().activeSseClients.add(1);
}

export function recordSseClientDisconnected(count = 1): void {
  if (count > 0) {
    getCanvasMetrics().activeSseClients.add(-count);
  }
}

export function recordBroadcastLatencyMs(latencyMs: number): void {
  getCanvasMetrics().broadcastLatencyMs.record(Math.max(0, latencyMs));
}

export function recordViewportChunksFetched(count: number): void {
  getCanvasMetrics().viewportChunksFetched.record(count);
}

export function recordHttpRequestStarted(): void {
  getCanvasMetrics().activeHttpRequests.add(1);
}

export function recordHttpRequestFinished(): void {
  getCanvasMetrics().activeHttpRequests.add(-1);
}

export function recordRedisOperation(
  operation: RedisOperationName,
  durationSeconds: number,
  failed: boolean,
): void {
  const m = getCanvasMetrics();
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

  const rpcMetadata = context.active().getValue(RPC_METADATA_KEY);
  if (
    typeof rpcMetadata === 'object' &&
    rpcMetadata !== null &&
    'type' in rpcMetadata &&
    rpcMetadata.type === 'http'
  ) {
    Reflect.set(rpcMetadata, 'route', route);
  }

  const span = trace.getActiveSpan();
  if (span) {
    span.setAttribute('http.route', route);
    span.updateName(`${req.method} ${route}`);
  }
}

export async function withSpan<T>(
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
  spanName: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const startMs = performance.now();
  let failed = false;
  try {
    return await withSpan(spanName, attributes, fn);
  } catch (err: unknown) {
    failed = true;
    throw err;
  } finally {
    recordRedisOperation(operation, (performance.now() - startMs) / 1_000, failed);
  }
}
