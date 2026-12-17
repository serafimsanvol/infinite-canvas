import { randomInt } from 'node:crypto';
import {
  CHUNK_SIZE,
  PALETTE_SIZE,
  apiErrorResponseSchema,
  chunkId,
  pixelWriteResponseSchema,
  sseInitEventSchema,
  type ViewportBounds,
} from '@infinite-canvas/shared';

type SimulatorMode =
  | 'mixed'
  | 'stress'
  | 'writes'
  | 'reads'
  | 'sse'
  | 'cooldown'
  | 'combined'
  | 'chunks';

interface ModeDefaults {
  readonly durationSec: number;
  readonly bots: number;
  readonly readers: number;
  readonly viewers: number;
  readonly radius: number;
  readonly cookies: number;
}

const MODE_DEFAULTS: Record<SimulatorMode, ModeDefaults> = {
  mixed: { durationSec: 15, bots: 20, readers: 0, viewers: 5, radius: 128, cookies: 4 },
  writes: { durationSec: 60, bots: 128, readers: 0, viewers: 0, radius: 128, cookies: 4 },
  reads: { durationSec: 60, bots: 0, readers: 128, viewers: 0, radius: 128, cookies: 4 },
  sse: { durationSec: 60, bots: 20, readers: 0, viewers: 1_500, radius: 128, cookies: 4 },
  cooldown: { durationSec: 60, bots: 128, readers: 0, viewers: 0, radius: 128, cookies: 4 },
  combined: { durationSec: 60, bots: 64, readers: 32, viewers: 500, radius: 128, cookies: 4 },
  stress: { durationSec: 60, bots: 64, readers: 32, viewers: 500, radius: 128, cookies: 4 },
  chunks: { durationSec: 60, bots: 128, readers: 0, viewers: 0, radius: 128, cookies: 4 },
};

const VALID_MODES = Object.keys(MODE_DEFAULTS);
const READ_GRID_SIZE = 8;
const READ_VIEWPORT_SIDE = 6; // 6x6 = 36 chunks (MAX_CHUNKS_PER_REQUEST)
const MAX_LATENCY_SAMPLES = 200_000;

interface SimulatorConfig {
  readonly targetUrl: string;
  readonly mode: SimulatorMode;
  readonly durationSec: number;
  readonly bots: number;
  readonly readers: number;
  readonly viewers: number;
  readonly radius: number;
  readonly cookies: number;
}

class LatencyTracker {
  private readonly samples: number[] = [];
  private totalCount = 0;

  add(ms: number): void {
    this.totalCount += 1;
    if (this.samples.length < MAX_LATENCY_SAMPLES) {
      this.samples.push(ms);
      return;
    }
    const slot = randomInt(0, this.totalCount);
    if (slot < MAX_LATENCY_SAMPLES) {
      this.samples[slot] = ms;
    }
  }

  get count(): number {
    return this.totalCount;
  }

  summary(): { p50: number; p95: number; p99: number } {
    const sorted = this.samples.toSorted((a, b) => a - b);
    return {
      p50: Number(percentile(sorted, 50).toFixed(1)),
      p95: Number(percentile(sorted, 95).toFixed(1)),
      p99: Number(percentile(sorted, 99).toFixed(1)),
    };
  }
}

interface SimulatorStats {
  placed200: number;
  rejected429: number;
  errors: number;
  chunkQueries: number;
  chunksReturned: number;
  viewportUpdates: number;
  sseActiveCurrent: number;
  sseActivePeak: number;
  sseEvents: number;
  uniqueChunksTargeted: number;
  writeLatencies: LatencyTracker;
  readLatencies: LatencyTracker;
}

function isSimulatorMode(value: string): value is SimulatorMode {
  return Object.hasOwn(MODE_DEFAULTS, value);
}

function parseIntEnv(raw: string | undefined, fallback: number, min: number, name: string): number {
  if (!raw || raw.trim().length === 0) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    const expected = min === 0 ? 'non-negative integer' : 'positive integer';
    throw new Error(`Invalid ${name}: expected ${expected}, got "${raw}"`);
  }
  return value;
}

function loadSimulatorConfig(): SimulatorConfig {
  const rawMode = (process.env.MODE ?? 'mixed').trim().toLowerCase();
  if (!isSimulatorMode(rawMode)) {
    throw new Error(`Invalid MODE "${rawMode}": expected one of ${VALID_MODES.join(', ')}`);
  }
  const defaults = MODE_DEFAULTS[rawMode];
  const targetUrl = (process.env.TARGET_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
  return {
    targetUrl,
    mode: rawMode,
    durationSec: parseIntEnv(process.env.DURATION_SEC, defaults.durationSec, 1, 'DURATION_SEC'),
    bots: parseIntEnv(process.env.BOTS, defaults.bots, 0, 'BOTS'),
    readers: parseIntEnv(process.env.READERS, defaults.readers, 0, 'READERS'),
    viewers: parseIntEnv(process.env.VIEWERS, defaults.viewers, 0, 'VIEWERS'),
    radius: parseIntEnv(process.env.RADIUS, defaults.radius, 1, 'RADIUS'),
    cookies: parseIntEnv(process.env.COOKIES, defaults.cookies, 1, 'COOKIES'),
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

function parseChunkSummaries(body: unknown): Array<{ cx: number; cy: number; ver: number }> {
  if (typeof body !== 'object' || body === null || !('chunks' in body)) {
    return [];
  }
  const rawChunks = body.chunks;
  if (!Array.isArray(rawChunks)) {
    return [];
  }
  const result: Array<{ cx: number; cy: number; ver: number }> = [];
  for (const item of rawChunks) {
    if (
      typeof item === 'object' &&
      item !== null &&
      'cx' in item &&
      'cy' in item &&
      'ver' in item &&
      typeof item.cx === 'number' &&
      typeof item.cy === 'number' &&
      typeof item.ver === 'number'
    ) {
      result.push({ cx: item.cx, cy: item.cy, ver: item.ver });
    }
  }
  return result;
}

function pickHotspotCoords(): { x: number; y: number } {
  return {
    x: randomInt(0, CHUNK_SIZE),
    y: randomInt(0, CHUNK_SIZE),
  };
}

type BotRole = 'normal' | 'spammer' | 'unthrottled' | 'cooldown';

interface PainterOptions {
  readonly role: BotRole;
  readonly fixedCookie?: string;
  readonly pickCoords: () => { x: number; y: number };
}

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

/* oxlint-disable no-await-in-loop -- bot, reader, and SSE loops execute sequential I/O by design */
async function seedReadGrid(targetUrl: string, signal: AbortSignal): Promise<void> {
  const coords: Array<{ x: number; y: number; color: number }> = [];
  for (let cy = 0; cy < READ_GRID_SIZE; cy++) {
    for (let cx = 0; cx < READ_GRID_SIZE; cx++) {
      coords.push({
        x: cx * CHUNK_SIZE,
        y: cy * CHUNK_SIZE,
        color: 1 + ((cx + cy) % (PALETTE_SIZE - 1)),
      });
    }
  }

  let cursor = 0;
  let seeded = 0;
  const worker = async (): Promise<void> => {
    while (!signal.aborted) {
      const idx = cursor++;
      const pixel = coords[idx];
      if (!pixel) {
        return;
      }
      const res = await fetch(`${targetUrl}/api/pixels`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(pixel),
        signal,
      });
      await res.arrayBuffer();
      if (res.status === 200) {
        seeded += 1;
      }
    }
  };

  await Promise.all(Array.from({ length: 16 }, () => worker()));
  if (seeded === 0 && !signal.aborted) {
    throw new Error(`Failed to seed read grid at ${targetUrl}: 0/${coords.length} chunks seeded`);
  }
}

async function mintCookies(
  targetUrl: string,
  count: number,
  signal: AbortSignal,
): Promise<string[]> {
  const cookies: string[] = [];
  for (let i = 0; i < count && !signal.aborted; i++) {
    const res = await fetch(`${targetUrl}/api/pixels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: i, y: 0, color: 1 }),
      signal,
    });
    await res.arrayBuffer();
    const cookie = extractCookiePair(res);
    if (cookie) {
      cookies.push(cookie);
    }
  }
  if (cookies.length === 0 && !signal.aborted) {
    throw new Error(`Failed to acquire player_id cookies from ${targetUrl}`);
  }
  return cookies;
}

async function runPainterBot(
  config: SimulatorConfig,
  options: PainterOptions,
  stats: SimulatorStats,
  signal: AbortSignal,
): Promise<void> {
  let cookie: string | null = options.fixedCookie ?? null;
  const persistCookie = options.role === 'normal' || options.role === 'spammer';

  // Stagger normal/spammer startup slightly so requests spread naturally across the window.
  if (persistCookie) {
    await sleep(randomInt(0, 500), signal);
  }

  while (!signal.aborted) {
    const { x, y } = options.pickCoords();
    const color = randomInt(1, PALETTE_SIZE);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (cookie) {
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
      stats.writeLatencies.add(performance.now() - startedAt);

      if (persistCookie) {
        const nextCookie = extractCookiePair(res);
        if (nextCookie) {
          cookie = nextCookie;
        }
      }

      if (res.status === 200 || res.status === 429) {
        if (res.status === 200) {
          stats.placed200 += 1;
        } else {
          stats.rejected429 += 1;
        }
        const delayMs = await computeBotDelayMs(options.role, res);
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

async function runChunkReader(
  config: SimulatorConfig,
  stats: SimulatorStats,
  signal: AbortSignal,
): Promise<void> {
  const maxOrigin = READ_GRID_SIZE - READ_VIEWPORT_SIDE;
  const knownCache = new Map<string, number>();
  let iteration = 0;

  while (!signal.aborted) {
    const minCx = randomInt(0, maxOrigin + 1);
    const minCy = randomInt(0, maxOrigin + 1);
    const maxCx = minCx + READ_VIEWPORT_SIDE - 1;
    const maxCy = minCy + READ_VIEWPORT_SIDE - 1;

    const useWarmKnown = iteration % 2 === 1 && knownCache.size > 0;
    iteration += 1;

    let payload: Record<string, unknown> = { minCx, maxCx, minCy, maxCy };
    if (useWarmKnown) {
      const known: Record<string, number> = {};
      for (let cy = minCy; cy <= maxCy; cy++) {
        for (let cx = minCx; cx <= maxCx; cx++) {
          const id = chunkId(cx, cy);
          const ver = knownCache.get(id);
          if (ver !== undefined) {
            known[id] = ver;
          }
        }
      }
      if (Object.keys(known).length > 0) {
        payload = { minCx, maxCx, minCy, maxCy, known };
      }
    }

    const startedAt = performance.now();
    try {
      const res = await fetch(`${config.targetUrl}/api/chunks`, {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      });
      stats.readLatencies.add(performance.now() - startedAt);

      if (res.status === 200) {
        const chunks = parseChunkSummaries(await res.json());
        stats.chunkQueries += 1;
        stats.chunksReturned += chunks.length;
        for (const chunk of chunks) {
          knownCache.set(chunkId(chunk.cx, chunk.cy), chunk.ver);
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

interface ViewerOptions {
  readonly initialBounds: ViewportBounds;
  readonly panAndQuery: boolean;
  readonly startupStaggerMs: number;
}

async function runSseViewer(
  config: SimulatorConfig,
  options: ViewerOptions,
  stats: SimulatorStats,
  signal: AbortSignal,
): Promise<void> {
  if (options.startupStaggerMs > 0) {
    await sleep(randomInt(0, options.startupStaggerMs), signal);
  }

  let bounds = options.initialBounds;

  while (!signal.aborted) {
    let shiftTimer: ReturnType<typeof setInterval> | null = null;
    let countedActive = false;
    try {
      const streamUrl =
        `${config.targetUrl}/api/stream?minCx=${bounds.minCx}&maxCx=${bounds.maxCx}` +
        `&minCy=${bounds.minCy}&maxCy=${bounds.maxCy}`;
      const res = await fetch(streamUrl, { signal });
      if (res.status !== 200 || !res.body) {
        stats.errors += 1;
        await sleep(500, signal);
        continue;
      }

      const cookie = extractCookiePair(res);
      if (options.panAndQuery) {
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
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let clientId: string | null = null;

      if (options.panAndQuery) {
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
      }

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
                  if (!countedActive) {
                    countedActive = true;
                    stats.sseActiveCurrent += 1;
                    if (stats.sseActiveCurrent > stats.sseActivePeak) {
                      stats.sseActivePeak = stats.sseActiveCurrent;
                    }
                  }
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
      await sleep(500, signal);
    } finally {
      if (countedActive) {
        stats.sseActiveCurrent -= 1;
      }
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
    chunksReturned: 0,
    viewportUpdates: 0,
    sseActiveCurrent: 0,
    sseActivePeak: 0,
    sseEvents: 0,
    uniqueChunksTargeted: 0,
    writeLatencies: new LatencyTracker(),
    readLatencies: new LatencyTracker(),
  };

  const controller = new AbortController();
  const stop = (): void => {
    controller.abort();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  if (config.readers > 0) {
    await seedReadGrid(config.targetUrl, controller.signal);
  }

  let sharedCookies: string[] = [];
  if (config.mode === 'cooldown' && config.bots > 0) {
    sharedCookies = await mintCookies(config.targetUrl, config.cookies, controller.signal);
  }

  if (controller.signal.aborted) {
    return;
  }

  const normalCount =
    config.mode === 'mixed' && config.bots > 0 ? Math.max(1, Math.round(config.bots * 0.7)) : 0;
  const spammerCount = config.mode === 'mixed' ? Math.max(0, config.bots - normalCount) : 0;

  console.log(
    `[simulate] mode=${config.mode} target=${config.targetUrl} duration=${config.durationSec}s ` +
      `bots=${config.bots} readers=${config.readers} viewers=${config.viewers}` +
      (config.mode === 'mixed' ? ` (normal=${normalCount}, spammer=${spammerCount})` : '') +
      (config.mode === 'cooldown' ? ` (cookies=${sharedCookies.length})` : ''),
  );

  const randomRadiusCoords = (): { x: number; y: number } => ({
    x: randomInt(-config.radius, config.radius),
    y: randomInt(-config.radius, config.radius),
  });

  const baseCx = randomInt(-10_000_000, 10_000_000);
  const baseCy = randomInt(-10_000_000, 10_000_000);
  const uniqueChunkCoords = (): { x: number; y: number } => {
    const idx = stats.uniqueChunksTargeted;
    stats.uniqueChunksTargeted += 1;
    const cx = baseCx + (idx % 10_000);
    const cy = baseCy + Math.floor(idx / 10_000);
    return { x: cx * CHUNK_SIZE, y: cy * CHUNK_SIZE };
  };

  const startedAt = performance.now();
  const timeout = setTimeout(stop, config.durationSec * 1_000);
  timeout.unref();

  const tasks: Promise<void>[] = [];
  if (config.mode === 'mixed') {
    for (let i = 0; i < normalCount; i++) {
      tasks.push(
        runPainterBot(
          config,
          { role: 'normal', pickCoords: randomRadiusCoords },
          stats,
          controller.signal,
        ),
      );
    }
    for (let i = 0; i < spammerCount; i++) {
      tasks.push(
        runPainterBot(
          config,
          { role: 'spammer', pickCoords: randomRadiusCoords },
          stats,
          controller.signal,
        ),
      );
    }
  } else if (config.mode === 'cooldown') {
    for (let i = 0; i < config.bots; i++) {
      tasks.push(
        runPainterBot(
          config,
          {
            role: 'cooldown',
            fixedCookie: sharedCookies[i % sharedCookies.length],
            pickCoords: randomRadiusCoords,
          },
          stats,
          controller.signal,
        ),
      );
    }
  } else {
    const pickCoords =
      config.mode === 'sse'
        ? pickHotspotCoords
        : config.mode === 'chunks'
          ? uniqueChunkCoords
          : randomRadiusCoords;
    for (let i = 0; i < config.bots; i++) {
      tasks.push(
        runPainterBot(config, { role: 'unthrottled', pickCoords }, stats, controller.signal),
      );
    }
  }

  for (let i = 0; i < config.readers; i++) {
    tasks.push(runChunkReader(config, stats, controller.signal));
  }

  const viewerOptions: ViewerOptions =
    config.mode === 'mixed'
      ? {
          initialBounds: { minCx: -1, maxCx: 0, minCy: -1, maxCy: 0 },
          panAndQuery: true,
          startupStaggerMs: 0,
        }
      : config.mode === 'sse'
        ? {
            initialBounds: { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 },
            panAndQuery: false,
            startupStaggerMs: 2_000,
          }
        : {
            initialBounds: { minCx: -1, maxCx: 0, minCy: -1, maxCy: 0 },
            panAndQuery: false,
            startupStaggerMs: 1_500,
          };

  for (let i = 0; i < config.viewers; i++) {
    tasks.push(runSseViewer(config, viewerOptions, stats, controller.signal));
  }

  await Promise.allSettled(tasks);
  clearTimeout(timeout);

  const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1_000);
  const totalWrites = stats.placed200 + stats.rejected429;
  const totalRequests = totalWrites + stats.chunkQueries + stats.viewportUpdates;

  const summary: Record<string, unknown> = {
    mode: config.mode,
    elapsedSec: Number(elapsedSec.toFixed(2)),
    totalRequests,
    rps: Number((totalRequests / elapsedSec).toFixed(1)),
    placed200: stats.placed200,
    rejected429: stats.rejected429,
    chunkQueries: stats.chunkQueries,
    chunksReturned: stats.chunksReturned,
    viewportUpdates: stats.viewportUpdates,
    ssePeakConnected: stats.sseActivePeak,
    sseEventsReceived: stats.sseEvents,
    errors: stats.errors,
  };

  if (config.mode === 'chunks') {
    summary.uniqueChunksTargeted = stats.uniqueChunksTargeted;
  }
  if (stats.writeLatencies.count > 0) {
    summary.writeLatencyMs = stats.writeLatencies.summary();
  }
  if (stats.readLatencies.count > 0) {
    summary.readLatencyMs = stats.readLatencies.summary();
  }

  console.log(JSON.stringify(summary, null, 2));

  if (config.mode === 'mixed') {
    if (stats.errors > 0 || stats.placed200 === 0) {
      process.exitCode = 1;
    }
  } else if (totalRequests === 0 && stats.sseActivePeak === 0) {
    process.exitCode = 1;
  }
}

await main();
