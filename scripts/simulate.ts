import { randomInt } from 'node:crypto';
import {
  CHUNK_COORD_MAX,
  CHUNK_COORD_MIN,
  CHUNK_SIZE,
  MAX_CHUNKS_PER_REQUEST,
  PALETTE_SIZE,
  apiErrorResponseSchema,
  chunkId,
  chunksResponseSchema,
  pixelWriteResponseSchema,
  sseInitEventSchema,
  type ChunksQueryRequest,
  type KnownChunkVersions,
  type PixelWriteRequest,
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

type BotRole = 'normal' | 'spammer' | 'unthrottled';
type BotPolicy = 'mixed' | 'shared-cookie' | 'anonymous';
type CoordsStrategy = 'radius' | 'hotspot' | 'unique-chunk';

interface ModeDefaults {
  readonly durationSec: number;
  readonly bots: number;
  readonly readers: number;
  readonly viewers: number;
  readonly radius: number;
  readonly cookies: number;
}

interface ViewerOptions {
  readonly initialBounds: ViewportBounds;
  readonly panAndQuery: boolean;
  readonly startupStaggerMs: number;
}

interface ModeProfile {
  readonly defaults: ModeDefaults;
  readonly botPolicy: BotPolicy;
  readonly coords: CoordsStrategy;
  readonly viewer: ViewerOptions;
  readonly strictExit: boolean;
}

interface SimulatorConfig extends ModeDefaults {
  readonly targetUrl: string;
  readonly mode: SimulatorMode;
  readonly profile: ModeProfile;
}

interface PainterOptions {
  readonly role: BotRole;
  readonly fixedCookie?: string;
  readonly pickCoords: () => { x: number; y: number };
}

const BASE_DEFAULTS: ModeDefaults = {
  durationSec: 60,
  bots: 0,
  readers: 0,
  viewers: 0,
  radius: 128,
  cookies: 4,
};

const ORIGIN_2X2: ViewportBounds = { minCx: -1, maxCx: 0, minCy: -1, maxCy: 0 };
const HOTSPOT_1X1: ViewportBounds = { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 };
const DEFAULT_VIEWER: ViewerOptions = {
  initialBounds: ORIGIN_2X2,
  panAndQuery: false,
  startupStaggerMs: 1_500,
};

function defineProfile(
  defaults: Partial<ModeDefaults>,
  overrides: Partial<Omit<ModeProfile, 'defaults'>> = {},
): ModeProfile {
  return {
    defaults: { ...BASE_DEFAULTS, ...defaults },
    botPolicy: overrides.botPolicy ?? 'anonymous',
    coords: overrides.coords ?? 'radius',
    viewer: overrides.viewer ?? DEFAULT_VIEWER,
    strictExit: overrides.strictExit ?? false,
  };
}

const COMBINED_PROFILE = defineProfile({ bots: 64, readers: 32, viewers: 500 });

const MODE_PROFILES: Record<SimulatorMode, ModeProfile> = {
  mixed: defineProfile(
    { durationSec: 15, bots: 20, viewers: 5 },
    {
      botPolicy: 'mixed',
      viewer: { initialBounds: ORIGIN_2X2, panAndQuery: true, startupStaggerMs: 0 },
      strictExit: true,
    },
  ),
  writes: defineProfile({ bots: 128 }),
  reads: defineProfile({ readers: 128 }),
  sse: defineProfile(
    { bots: 20, viewers: 1_500 },
    {
      coords: 'hotspot',
      viewer: { initialBounds: HOTSPOT_1X1, panAndQuery: false, startupStaggerMs: 2_000 },
    },
  ),
  cooldown: defineProfile({ bots: 128 }, { botPolicy: 'shared-cookie' }),
  combined: COMBINED_PROFILE,
  stress: COMBINED_PROFILE,
  chunks: defineProfile({ bots: 128 }, { coords: 'unique-chunk' }),
};

const VALID_MODES = Object.keys(MODE_PROFILES);
const READ_GRID_SIZE = 8;
const READ_VIEWPORT_SIDE = Math.floor(Math.sqrt(MAX_CHUNKS_PER_REQUEST));
const SETUP_CONCURRENCY = 16;
const UNIQUE_CHUNK_ROW_WIDTH = 10_000;
const UNIQUE_CHUNK_MARGIN = 1_000_000;
const MAX_LATENCY_SAMPLES = 200_000;
const JSON_HEADERS = { 'content-type': 'application/json' } as const;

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
  writeLatencies: LatencyTracker;
  readLatencies: LatencyTracker;
}

function isSimulatorMode(value: string): value is SimulatorMode {
  return Object.hasOwn(MODE_PROFILES, value);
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
  const profile = MODE_PROFILES[rawMode];
  const { defaults } = profile;
  const targetUrl = (process.env.TARGET_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
  return {
    targetUrl,
    mode: rawMode,
    profile,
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
  return raw ? (raw.split(';')[0] ?? null) : null;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

function postPixel(
  targetUrl: string,
  pixel: PixelWriteRequest,
  cookie: string | null,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(`${targetUrl}/api/pixels`, {
    method: 'POST',
    headers: cookie ? { ...JSON_HEADERS, cookie } : JSON_HEADERS,
    body: JSON.stringify(pixel),
    signal,
  });
}

function createCoordPicker(
  strategy: CoordsStrategy,
  radius: number,
): { pickCoords: () => { x: number; y: number }; uniqueCount: () => number } {
  if (strategy === 'hotspot') {
    return {
      pickCoords: () => ({ x: randomInt(0, CHUNK_SIZE), y: randomInt(0, CHUNK_SIZE) }),
      uniqueCount: () => 0,
    };
  }
  if (strategy === 'unique-chunk') {
    const baseCx = randomInt(
      CHUNK_COORD_MIN + UNIQUE_CHUNK_MARGIN,
      CHUNK_COORD_MAX - UNIQUE_CHUNK_MARGIN,
    );
    const baseCy = randomInt(
      CHUNK_COORD_MIN + UNIQUE_CHUNK_MARGIN,
      CHUNK_COORD_MAX - UNIQUE_CHUNK_MARGIN,
    );
    let nextIdx = 0;
    return {
      pickCoords: () => {
        const idx = nextIdx++;
        const cx = baseCx + (idx % UNIQUE_CHUNK_ROW_WIDTH);
        const cy = baseCy + Math.floor(idx / UNIQUE_CHUNK_ROW_WIDTH);
        return { x: cx * CHUNK_SIZE, y: cy * CHUNK_SIZE };
      },
      uniqueCount: () => nextIdx,
    };
  }
  return {
    pickCoords: () => ({ x: randomInt(-radius, radius), y: randomInt(-radius, radius) }),
    uniqueCount: () => 0,
  };
}

function buildKnownVersions(
  bounds: ViewportBounds,
  cache: ReadonlyMap<string, number>,
): KnownChunkVersions | undefined {
  const known: KnownChunkVersions = {};
  let count = 0;
  for (let cy = bounds.minCy; cy <= bounds.maxCy; cy++) {
    for (let cx = bounds.minCx; cx <= bounds.maxCx; cx++) {
      const id = chunkId(cx, cy);
      const ver = cache.get(id);
      if (ver !== undefined) {
        known[id] = ver;
        count += 1;
      }
    }
  }
  return count > 0 ? known : undefined;
}

function buildPainterOptions(
  policy: BotPolicy,
  botCount: number,
  sharedCookies: readonly string[],
  pickCoords: () => { x: number; y: number },
): PainterOptions[] {
  if (botCount === 0) {
    return [];
  }
  if (policy === 'mixed') {
    const normalCount = Math.max(1, Math.round(botCount * 0.7));
    return Array.from({ length: botCount }, (_, i) => ({
      role: i < normalCount ? 'normal' : 'spammer',
      pickCoords,
    }));
  }
  return Array.from({ length: botCount }, (_, i) => {
    const fixedCookie =
      policy === 'shared-cookie' ? sharedCookies[i % sharedCookies.length] : undefined;
    return fixedCookie !== undefined
      ? { role: 'unthrottled', fixedCookie, pickCoords }
      : { role: 'unthrottled', pickCoords };
  });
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

async function runPool(
  count: number,
  concurrency: number,
  signal: AbortSignal,
  task: (index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (!signal.aborted) {
      const idx = cursor++;
      if (idx >= count) {
        return;
      }
      try {
        /* oxlint-disable-next-line no-await-in-loop -- pool worker drains items sequentially */
        await task(idx);
      } catch (err) {
        if (signal.aborted) {
          return;
        }
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, count) }, () => worker()));
}

async function seedReadGrid(targetUrl: string, signal: AbortSignal): Promise<void> {
  const total = READ_GRID_SIZE * READ_GRID_SIZE;
  let seeded = 0;
  await runPool(total, SETUP_CONCURRENCY, signal, async (idx) => {
    const cx = idx % READ_GRID_SIZE;
    const cy = Math.floor(idx / READ_GRID_SIZE);
    const res = await postPixel(
      targetUrl,
      { x: cx * CHUNK_SIZE, y: cy * CHUNK_SIZE, color: 1 + ((cx + cy) % (PALETTE_SIZE - 1)) },
      null,
      signal,
    );
    await res.arrayBuffer();
    if (res.status === 200) {
      seeded += 1;
    }
  });
  if (seeded === 0 && !signal.aborted) {
    throw new Error(`Failed to seed read grid at ${targetUrl}: 0/${total} chunks seeded`);
  }
}

async function mintCookies(
  targetUrl: string,
  count: number,
  signal: AbortSignal,
): Promise<string[]> {
  const cookies: string[] = [];
  await runPool(count, SETUP_CONCURRENCY, signal, async (idx) => {
    const res = await postPixel(targetUrl, { x: idx, y: 0, color: 1 }, null, signal);
    await res.arrayBuffer();
    const cookie = extractCookiePair(res);
    if (cookie) {
      cookies.push(cookie);
    }
  });
  if (cookies.length === 0 && !signal.aborted) {
    throw new Error(`Failed to acquire player_id cookies from ${targetUrl}`);
  }
  return cookies;
}

async function runPainterBot(
  targetUrl: string,
  options: PainterOptions,
  stats: SimulatorStats,
  signal: AbortSignal,
): Promise<void> {
  let cookie: string | null = options.fixedCookie ?? null;
  const persistCookie = options.role === 'normal' || options.role === 'spammer';
  if (persistCookie) {
    await sleep(randomInt(0, 500), signal);
  }

  /* oxlint-disable no-await-in-loop -- bot issues sequential HTTP requests by design */
  while (!signal.aborted) {
    const { x, y } = options.pickCoords();
    const startedAt = performance.now();
    try {
      const res = await postPixel(
        targetUrl,
        { x, y, color: randomInt(1, PALETTE_SIZE) },
        cookie,
        signal,
      );
      stats.writeLatencies.add(performance.now() - startedAt);

      if (persistCookie) {
        cookie = extractCookiePair(res) ?? cookie;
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
  /* oxlint-enable no-await-in-loop */
}

async function runChunkReader(
  targetUrl: string,
  stats: SimulatorStats,
  signal: AbortSignal,
): Promise<void> {
  const maxOrigin = READ_GRID_SIZE - READ_VIEWPORT_SIDE;
  const knownCache = new Map<string, number>();
  let iteration = 0;

  /* oxlint-disable no-await-in-loop -- reader issues sequential chunk queries by design */
  while (!signal.aborted) {
    const minCx = randomInt(0, maxOrigin + 1);
    const minCy = randomInt(0, maxOrigin + 1);
    const bounds: ViewportBounds = {
      minCx,
      maxCx: minCx + READ_VIEWPORT_SIDE - 1,
      minCy,
      maxCy: minCy + READ_VIEWPORT_SIDE - 1,
    };
    const useWarmKnown = iteration % 2 === 1 && knownCache.size > 0;
    iteration += 1;
    const known = useWarmKnown ? buildKnownVersions(bounds, knownCache) : undefined;
    const payload: ChunksQueryRequest = known ? { ...bounds, known } : bounds;

    const startedAt = performance.now();
    try {
      const res = await fetch(`${targetUrl}/api/chunks`, {
        method: 'QUERY',
        headers: JSON_HEADERS,
        body: JSON.stringify(payload),
        signal,
      });
      stats.readLatencies.add(performance.now() - startedAt);

      if (res.status === 200) {
        const parsed = chunksResponseSchema.safeParse(await res.json());
        if (parsed.success) {
          stats.chunkQueries += 1;
          stats.chunksReturned += parsed.data.chunks.length;
          for (const chunk of parsed.data.chunks) {
            knownCache.set(chunkId(chunk.cx, chunk.cy), chunk.ver);
          }
        } else {
          stats.errors += 1;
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
  /* oxlint-enable no-await-in-loop */
}

function startViewportPanner(
  targetUrl: string,
  cookie: string,
  state: { clientId: string | null; bounds: ViewportBounds },
  stats: SimulatorStats,
  signal: AbortSignal,
): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    if (!state.clientId || signal.aborted) {
      return;
    }
    const shiftX = randomInt(-1, 1);
    const shiftY = randomInt(-1, 1);
    state.bounds = { minCx: shiftX, maxCx: shiftX + 1, minCy: shiftY, maxCy: shiftY + 1 };
    const { clientId, bounds } = state;
    void (async () => {
      try {
        const vpRes = await fetch(`${targetUrl}/api/stream/${clientId}/viewport`, {
          method: 'PUT',
          headers: { ...JSON_HEADERS, cookie },
          body: JSON.stringify(bounds),
          signal,
        });
        if (vpRes.status === 204) {
          stats.viewportUpdates += 1;
        } else {
          await vpRes.arrayBuffer();
          stats.errors += 1;
        }
      } catch {
        if (!signal.aborted) {
          stats.errors += 1;
        }
      }
    })();
  }, 4_000);
  timer.unref();
  return timer;
}

function handleSseFrame(
  frame: string,
  stats: SimulatorStats,
  onInit: (clientId: string) => void,
): void {
  if (frame.startsWith('event: init\n')) {
    const dataLine = frame.split('\n')[1] ?? '';
    if (!dataLine.startsWith('data: ')) {
      return;
    }
    try {
      const parsed = sseInitEventSchema.safeParse(JSON.parse(dataLine.slice('data: '.length)));
      if (parsed.success) {
        onInit(parsed.data.clientId);
      }
    } catch {
      stats.errors += 1;
    }
  } else if (frame.startsWith('data: ')) {
    stats.sseEvents += 1;
  }
}

async function runSseViewer(
  targetUrl: string,
  options: ViewerOptions,
  stats: SimulatorStats,
  signal: AbortSignal,
): Promise<void> {
  if (options.startupStaggerMs > 0) {
    await sleep(randomInt(0, options.startupStaggerMs), signal);
  }

  const state: { clientId: string | null; bounds: ViewportBounds } = {
    clientId: null,
    bounds: options.initialBounds,
  };

  /* oxlint-disable no-await-in-loop -- SSE viewer reconnects and reads stream chunks sequentially */
  while (!signal.aborted) {
    let shiftTimer: ReturnType<typeof setInterval> | null = null;
    let countedActive = false;
    state.clientId = null;
    try {
      const { minCx, maxCx, minCy, maxCy } = state.bounds;
      const res = await fetch(
        `${targetUrl}/api/stream?minCx=${minCx}&maxCx=${maxCx}&minCy=${minCy}&maxCy=${maxCy}`,
        { signal },
      );
      if (res.status !== 200 || !res.body) {
        await res.arrayBuffer();
        stats.errors += 1;
        await sleep(500, signal);
        continue;
      }

      if (options.panAndQuery) {
        const cookie = extractCookiePair(res);
        const queryRes = await fetch(`${targetUrl}/api/chunks`, {
          method: 'QUERY',
          headers: JSON_HEADERS,
          body: JSON.stringify(state.bounds),
          signal,
        });
        await queryRes.arrayBuffer();
        if (queryRes.status === 200) {
          stats.chunkQueries += 1;
        } else {
          stats.errors += 1;
        }
        if (cookie) {
          shiftTimer = startViewportPanner(targetUrl, cookie, state, stats, signal);
        }
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });

        let idx = buffer.indexOf('\n\n');
        while (idx !== -1) {
          handleSseFrame(buffer.slice(0, idx), stats, (id) => {
            state.clientId = id;
            if (!countedActive) {
              countedActive = true;
              stats.sseActiveCurrent += 1;
              if (stats.sseActiveCurrent > stats.sseActivePeak) {
                stats.sseActivePeak = stats.sseActiveCurrent;
              }
            }
          });
          buffer = buffer.slice(idx + 2);
          idx = buffer.indexOf('\n\n');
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
  /* oxlint-enable no-await-in-loop */
}

async function main(): Promise<void> {
  const config = loadSimulatorConfig();
  const { profile, targetUrl } = config;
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
    writeLatencies: new LatencyTracker(),
    readLatencies: new LatencyTracker(),
  };

  const controller = new AbortController();
  const stop = (): void => {
    controller.abort();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const [sharedCookies] = await Promise.all([
    profile.botPolicy === 'shared-cookie' && config.bots > 0
      ? mintCookies(targetUrl, config.cookies, controller.signal)
      : Promise.resolve<string[]>([]),
    config.readers > 0 ? seedReadGrid(targetUrl, controller.signal) : Promise.resolve(),
  ]);
  if (controller.signal.aborted) {
    return;
  }

  const coordPicker = createCoordPicker(profile.coords, config.radius);
  const painterOptions = buildPainterOptions(
    profile.botPolicy,
    config.bots,
    sharedCookies,
    coordPicker.pickCoords,
  );
  const normalCount = painterOptions.filter((p) => p.role === 'normal').length;

  console.log(
    `[simulate] mode=${config.mode} target=${targetUrl} duration=${config.durationSec}s ` +
      `bots=${config.bots} readers=${config.readers} viewers=${config.viewers}` +
      (profile.botPolicy === 'mixed'
        ? ` (normal=${normalCount}, spammer=${config.bots - normalCount})`
        : '') +
      (profile.botPolicy === 'shared-cookie' ? ` (cookies=${sharedCookies.length})` : ''),
  );

  const startedAt = performance.now();
  const timeout = setTimeout(stop, config.durationSec * 1_000);
  timeout.unref();

  await Promise.allSettled([
    ...painterOptions.map((opts) => runPainterBot(targetUrl, opts, stats, controller.signal)),
    ...Array.from({ length: config.readers }, () =>
      runChunkReader(targetUrl, stats, controller.signal),
    ),
    ...Array.from({ length: config.viewers }, () =>
      runSseViewer(targetUrl, profile.viewer, stats, controller.signal),
    ),
  ]);
  clearTimeout(timeout);

  const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1_000);
  const totalRequests =
    stats.placed200 + stats.rejected429 + stats.chunkQueries + stats.viewportUpdates;
  const uniqueChunksTargeted = coordPicker.uniqueCount();

  const summary = {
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
    ...(uniqueChunksTargeted > 0 ? { uniqueChunksTargeted } : {}),
    ...(stats.writeLatencies.count > 0 ? { writeLatencyMs: stats.writeLatencies.summary() } : {}),
    ...(stats.readLatencies.count > 0 ? { readLatencyMs: stats.readLatencies.summary() } : {}),
  };

  console.log(JSON.stringify(summary, null, 2));

  if (profile.strictExit) {
    if (stats.errors > 0 || stats.placed200 === 0) {
      process.exitCode = 1;
    }
  } else if (totalRequests === 0 && stats.sseActivePeak === 0) {
    process.exitCode = 1;
  }
}

await main();
