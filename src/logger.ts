import { isSpanContextValid, trace } from '@opentelemetry/api';
import type { LogLevel } from './config.ts';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

function serializeFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value instanceof Error) {
      out[key] = {
        name: value.name,
        message: value.message,
        stack: value.stack,
      };
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function createLogger(minLevel: LogLevel): Logger {
  const threshold = LEVEL_PRIORITY[minLevel];

  function write(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
    if (LEVEL_PRIORITY[level] < threshold) {
      return;
    }

    const entry: Record<string, unknown> = {
      time: new Date().toISOString(),
      level,
      msg,
    };

    const spanContext = trace.getActiveSpan()?.spanContext();
    if (spanContext && isSpanContextValid(spanContext)) {
      entry['trace_id'] = spanContext.traceId;
      entry['span_id'] = spanContext.spanId;
    }

    if (fields) {
      Object.assign(entry, serializeFields(fields));
    }

    process.stdout.write(`${JSON.stringify(entry)}\n`);
  }

  return {
    debug: (msg, fields) => write('debug', msg, fields),
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
  };
}
