import { randomInt } from 'node:crypto';
import {
  PALETTE_SIZE,
  apiErrorResponseSchema,
  pixelWriteResponseSchema,
  sseInitEventSchema,
} from '@infinite-canvas/shared';

type SimulatorMode = 'mixed' | 'stress';

interface SimulatorConfig {
  readonly targetUrl: string;
  readonly mode: SimulatorMode;
  readonly durationSec: number;
  readonly bots: number;
  readonly viewers: number;
  readonly radius: number;
}

interface SimulatorStats {
  placed200: number;
  rejected429: number;
  errors: number;
  chunkQueries: number;
  viewportUpdates: number;
  sseEvents: number;
  latenciesMs: number[];
}

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (!raw || raw.trim().length === 0) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${name}: expected positive integer, got "${raw}"`);
  }
  return value;
}

function loadSimulatorConfig(): SimulatorConfig {
  const rawMode = (process.env.MODE ?? 'mixed').trim().toLowerCase();
  if (rawMode !== 'mixed' && rawMode !== 'stress') {
    throw new Error(`Invalid MODE "${rawMode}": expected "mixed" or "stress"`);
  }
  const targetUrl = (process.env.TARGET_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
  return {
    targetUrl,
    mode: rawMode,
    durationSec: parsePositiveInt(process.env.DURATION_SEC, 15, 'DURATION_SEC'),
    bots: parsePositiveInt(process.env.BOTS, 20, 'BOTS'),
    viewers: parsePositiveInt(process.env.VIEWERS, 5, 'VIEWERS'),
    radius: parsePositiveInt(process.env.RADIUS, 128, 'RADIUS'),
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function extractCookiePair(res: Response): string | null {
  const raw = res.headers.get('set-cookie');
  if (!raw) {
    return null;
  }
  return raw.split(';')[0] ?? null;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

type BotRole = 'normal' | 'spammer' | 'stress';

async function computeBotDelayMs(role: BotRole, res: Response): Promise<number> {
  if (role === 'normal' && res.status === 200) {
    const parsed = pixelWriteResponseSchema.safeParse(await res.json());
    const cooldownMs = parsed.success ? parsed.data.cooldownMs : 5_000;
    return cooldownMs + randomInt(100, 600);
  }
  if (role === 'normal' && res.status === 429) {
    const parsed = apiErrorResponseSchema.safeParse(await res.json());
    const waitMs = parsed.success && parsed.data.retryAfterMs ? parsed.data.retryAfterMs : 1_000;
    return waitMs + randomInt(50, 250);
  }
  await res.arrayBuffer();
  return role === 'spammer' ? randomInt(150, 450) : 0;
}

/* oxlint-disable no-await-in-loop -- bot and SSE viewer loops execute sequential I/O by design */
async function runPainterBot(
  config: SimulatorConfig,
  role: BotRole,
  stats: SimulatorStats,
  signal: AbortSignal,
): Promise<void> {
  let cookie: string | null = null;
  // Stagger normal/spammer startup slightly so requests spread naturally across the window.
  if (role !== 'stress') {
    await sleep(randomInt(0, 500), signal);
  }

  while (!signal.aborted) {
    const x = randomInt(-config.radius, config.radius);
    const y = randomInt(-config.radius, config.radius);
    const color = randomInt(1, PALETTE_SIZE);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (cookie && role !== 'stress') {
      headers.cookie = cookie;
    }

    const startedAt = performance.now();
    try {
      const res = await fetch(`${config.targetUrl}/api/pixels`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ x, y, color }),
        signal,
      });
      stats.latenciesMs.push(performance.now() - startedAt);

      const nextCookie = extractCookiePair(res);
      if (nextCookie && role !== 'stress') {
        cookie = nextCookie;
      }

      if (res.status === 200 || res.status === 429) {
        if (res.status === 200) {
          stats.placed200 += 1;
        } else {
          stats.rejected429 += 1;
        }
        const delayMs = await computeBotDelayMs(role, res);
        if (delayMs > 0) {
          await sleep(delayMs, signal);
        }
        continue;
      }

      await res.arrayBuffer();
      stats.errors += 1;
      await sleep(200, signal);
    } catch {
      if (signal.aborted) {
        return;
      }
      stats.errors += 1;
      await sleep(200, signal);
    }
  }
}

async function runSseViewer(
  config: SimulatorConfig,
  stats: SimulatorStats,
  signal: AbortSignal,
): Promise<void> {
  let bounds = { minCx: -1, maxCx: 0, minCy: -1, maxCy: 0 };

  while (!signal.aborted) {
    let shiftTimer: NodeJS.Timeout | null = null;
    try {
      const streamUrl =
        `${config.targetUrl}/api/stream?minCx=${bounds.minCx}&maxCx=${bounds.maxCx}` +
        `&minCy=${bounds.minCy}&maxCy=${bounds.maxCy}`;
      const res = await fetch(streamUrl, { signal });
      if (res.status !== 200 || !res.body) {
        stats.errors += 1;
        await sleep(300, signal);
        continue;
      }

      const cookie = extractCookiePair(res);
      const queryRes = await fetch(`${config.targetUrl}/api/chunks`, {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(bounds),
        signal,
      });
      if (queryRes.status === 200) {
        stats.chunkQueries += 1;
        await queryRes.arrayBuffer();
      } else {
        stats.errors += 1;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let clientId: string | null = null;

      shiftTimer = setInterval(() => {
        if (!clientId || !cookie || signal.aborted) {
          return;
        }
        const shiftX = randomInt(-1, 1);
        const shiftY = randomInt(-1, 1);
        bounds = {
          minCx: shiftX,
          maxCx: shiftX + 1,
          minCy: shiftY,
          maxCy: shiftY + 1,
        };
        void (async () => {
          try {
            const vpRes = await fetch(`${config.targetUrl}/api/stream/${clientId}/viewport`, {
              method: 'PUT',
              headers: { 'content-type': 'application/json', cookie },
              body: JSON.stringify(bounds),
              signal,
            });
            if (vpRes.status === 204) {
              stats.viewportUpdates += 1;
            } else {
              stats.errors += 1;
            }
          } catch {
            if (!signal.aborted) {
              stats.errors += 1;
            }
          }
        })();
      }, 4_000);
      shiftTimer.unref();

      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });

        while (true) {
          const idx = buffer.indexOf('\n\n');
          if (idx === -1) {
            break;
          }
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);

          if (frame.startsWith('event: init\n')) {
            const dataLine = frame.split('\n')[1] ?? '';
            if (dataLine.startsWith('data: ')) {
              try {
                const parsed = sseInitEventSchema.safeParse(
                  JSON.parse(dataLine.slice('data: '.length)),
                );
                if (parsed.success) {
                  clientId = parsed.data.clientId;
                }
              } catch {
                stats.errors += 1;
              }
            }
          } else if (frame.startsWith('data: ')) {
            stats.sseEvents += 1;
          }
        }
      }
    } catch {
      if (signal.aborted) {
        return;
      }
      stats.errors += 1;
      await sleep(300, signal);
    } finally {
      if (shiftTimer !== null) {
        clearInterval(shiftTimer);
      }
    }
  }
}
/* oxlint-enable no-await-in-loop */

async function main(): Promise<void> {
  const config = loadSimulatorConfig();
  const stats: SimulatorStats = {
    placed200: 0,
    rejected429: 0,
    errors: 0,
    chunkQueries: 0,
    viewportUpdates: 0,
    sseEvents: 0,
    latenciesMs: [],
  };

  const controller = new AbortController();
  const stop = (): void => {
    controller.abort();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const normalCount = config.mode === 'mixed' ? Math.max(1, Math.round(config.bots * 0.7)) : 0;
  const spammerCount = config.mode === 'mixed' ? Math.max(0, config.bots - normalCount) : 0;

  console.log(
    `[simulate] mode=${config.mode} target=${config.targetUrl} duration=${config.durationSec}s ` +
      `bots=${config.bots} (normal=${normalCount}, spammer=${spammerCount}) viewers=${config.viewers}`,
  );

  const startedAt = performance.now();
  const timeout = setTimeout(stop, config.durationSec * 1_000);
  timeout.unref();

  const tasks: Promise<void>[] = [];
  if (config.mode === 'mixed') {
    for (let i = 0; i < normalCount; i++) {
      tasks.push(runPainterBot(config, 'normal', stats, controller.signal));
    }
    for (let i = 0; i < spammerCount; i++) {
      tasks.push(runPainterBot(config, 'spammer', stats, controller.signal));
    }
  } else {
    for (let i = 0; i < config.bots; i++) {
      tasks.push(runPainterBot(config, 'stress', stats, controller.signal));
    }
  }

  for (let i = 0; i < config.viewers; i++) {
    tasks.push(runSseViewer(config, stats, controller.signal));
  }

  await Promise.allSettled(tasks);
  clearTimeout(timeout);

  const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1_000);
  const totalWrites = stats.placed200 + stats.rejected429;
  const sortedLatencies = stats.latenciesMs.toSorted((a, b) => a - b);

  console.log(
    JSON.stringify(
      {
        mode: config.mode,
        elapsedSec: Number(elapsedSec.toFixed(2)),
        totalPixelRequests: totalWrites,
        rps: Number((totalWrites / elapsedSec).toFixed(1)),
        placed200: stats.placed200,
        rejected429: stats.rejected429,
        chunkQueries: stats.chunkQueries,
        viewportUpdates: stats.viewportUpdates,
        sseEventsReceived: stats.sseEvents,
        errors: stats.errors,
        latencyMs: {
          p50: Number(percentile(sortedLatencies, 50).toFixed(1)),
          p95: Number(percentile(sortedLatencies, 95).toFixed(1)),
        },
      },
      null,
      2,
    ),
  );

  if (stats.errors > 0 || stats.placed200 === 0) {
    process.exitCode = 1;
  }
}

await main();
