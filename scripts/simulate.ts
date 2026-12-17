import { randomInt } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { availableParallelism } from 'node:os';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import {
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
  readonly rampSec: number;
  readonly bots: number;
  readonly spammers: number;
  readonly readers: number;
  readonly viewers: number;
  readonly radius: number;
  readonly cookies: number;
  readonly maxChunks: number;
  readonly workers: number;
}

interface ViewerOptions {
  readonly panArea: ViewportBounds;
  readonly viewportSide: number;
  readonly panAndQuery: boolean;
  readonly panIntervalMs: number;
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

interface ActorSpec {
  readonly globalIndex: number;
  readonly totalCount: number;
}

interface PainterOptions extends ActorSpec {
  readonly role: BotRole;
  readonly fixedCookie?: string;
  readonly pickCoords: () => { x: number; y: number };
}

interface WorkerSlice {
  readonly workerIndex: number;
  readonly workerCount: number;
  readonly targetUrl: string;
  readonly rampMs: number;
  readonly botPolicy: BotPolicy;
  readonly coords: CoordsStrategy;
  readonly radius: number;
  readonly maxChunks: number;
  readonly totalBots: number;
  readonly totalSpammers: number;
  readonly totalReaders: number;
  readonly totalViewers: number;
  readonly sharedCookies: readonly string[];
  readonly viewer: ViewerOptions;
  readonly sampleCap: number;
}

interface LatencySnapshot {
  readonly count: number;
  readonly samples: number[];
}

interface WorkerResult {
  readonly placed200: number;
  readonly rejected429: number;
  readonly errors: number;
  readonly chunkQueries: number;
  readonly chunksReturned: number;
  readonly viewportUpdates: number;
  readonly sseActivePeak: number;
  readonly sseEvents: number;
  readonly uniqueChunksTouched: number;
  readonly writeLatencies: LatencySnapshot;
  readonly readLatencies: LatencySnapshot;
}

const DEFAULT_STRESS_WORKERS = Math.min(4, Math.max(1, availableParallelism()));
const READ_GRID_SIZE = 8;
const READ_GRID_MIN_CX = -Math.floor(READ_GRID_SIZE / 2);
const READ_GRID_MAX_CX = READ_GRID_MIN_CX + READ_GRID_SIZE - 1;
const READ_VIEWPORT_SIDE = Math.floor(Math.sqrt(MAX_CHUNKS_PER_REQUEST));
const SETUP_CONCURRENCY = 32;
const UNIQUE_CHUNK_BASE = 1_000_000;
const UNIQUE_CHUNK_ROW_WIDTH = 1_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_LATENCY_SAMPLES = 200_000;
const JSON_HEADERS = { 'content-type': 'application/json' } as const;

const ORIGIN_2X2: ViewportBounds = { minCx: -1, maxCx: 0, minCy: -1, maxCy: 0 };
const HOTSPOT_1X1: ViewportBounds = { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 };
const WORLD_8X8: ViewportBounds = {
  minCx: READ_GRID_MIN_CX,
  maxCx: READ_GRID_MAX_CX,
  minCy: READ_GRID_MIN_CX,
  maxCy: READ_GRID_MAX_CX,
};

const BASE_DEFAULTS: ModeDefaults = {
  durationSec: 180,
  rampSec: 30,
  bots: 0,
  spammers: 0,
  readers: 0,
  viewers: 0,
  radius: 512,
  cookies: 8,
  maxChunks: 0,
  workers: DEFAULT_STRESS_WORKERS,
};

const DEFAULT_VIEWER: ViewerOptions = {
  panArea: ORIGIN_2X2,
  viewportSide: 2,
  panAndQuery: false,
  panIntervalMs: 0,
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

const COMBINED_PROFILE = defineProfile(
  {
    durationSec: 300,
    rampSec: 45,
    bots: 80,
    spammers: 48,
    readers: 36,
    viewers: 950,
    radius: 512,
    cookies: 8,
  },
  {
    viewer: {
      panArea: WORLD_8X8,
      viewportSide: 2,
      panAndQuery: true,
      panIntervalMs: 20_000,
    },
  },
);

const MODE_PROFILES: Record<SimulatorMode, ModeProfile> = {
  mixed: defineProfile(
    { durationSec: 15, rampSec: 0, bots: 20, viewers: 5, radius: 128, workers: 1 },
    {
      botPolicy: 'mixed',
      viewer: { panArea: ORIGIN_2X2, viewportSide: 2, panAndQuery: true, panIntervalMs: 4_000 },
      strictExit: true,
    },
  ),
  writes: defineProfile({ bots: 256 }),
  reads: defineProfile({ readers: 192 }),
  sse: defineProfile(
    { rampSec: 45, bots: 24, viewers: 1_550 },
    {
      coords: 'hotspot',
      viewer: { panArea: HOTSPOT_1X1, viewportSide: 1, panAndQuery: false, panIntervalMs: 0 },
    },
  ),
  cooldown: defineProfile({ bots: 256, cookies: 8 }, { botPolicy: 'shared-cookie' }),
  combined: COMBINED_PROFILE,
  stress: COMBINED_PROFILE,
  chunks: defineProfile({ bots: 256, maxChunks: 20_000 }, { coords: 'unique-chunk' }),
};

const VALID_MODES = Object.keys(MODE_PROFILES);

class LatencyTracker {
  private readonly samples: number[] = [];
  private totalCount = 0;
  private readonly cap: number;

  constructor(cap = MAX_LATENCY_SAMPLES) {
    this.cap = Math.max(1, cap);
  }

  add(ms: number): void {
    this.totalCount += 1;
    if (this.samples.length < this.cap) {
      this.samples.push(ms);
      return;
    }
    const slot = randomInt(0, this.totalCount);
    if (slot < this.cap) {
      this.samples[slot] = ms;
    }
  }

  snapshot(): LatencySnapshot {
    return { count: this.totalCount, samples: this.samples };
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readNumber(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`Invalid worker field "${key}": expected finite number`);
  }
  return val;
}

function readBoolean(obj: Record<string, unknown>, key: string): boolean {
  const val = obj[key];
  if (typeof val !== 'boolean') {
    throw new Error(`Invalid worker field "${key}": expected boolean`);
  }
  return val;
}

function readString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val !== 'string') {
    throw new Error(`Invalid worker field "${key}": expected string`);
  }
  return val;
}

function readStringArray(obj: Record<string, unknown>, key: string): string[] {
  const val = obj[key];
  if (!Array.isArray(val) || !val.every((item) => typeof item === 'string')) {
    throw new Error(`Invalid worker field "${key}": expected string[]`);
  }
  return val;
}

function readNumberArray(obj: Record<string, unknown>, key: string): number[] {
  const val = obj[key];
  if (!Array.isArray(val) || !val.every((item) => typeof item === 'number')) {
    throw new Error(`Invalid worker field "${key}": expected number[]`);
  }
  return val;
}

function parseBounds(raw: unknown): ViewportBounds {
  if (!isRecord(raw)) {
    throw new Error('Invalid ViewportBounds');
  }
  return {
    minCx: readNumber(raw, 'minCx'),
    maxCx: readNumber(raw, 'maxCx'),
    minCy: readNumber(raw, 'minCy'),
    maxCy: readNumber(raw, 'maxCy'),
  };
}

function parseBotPolicy(raw: string): BotPolicy {
  if (raw === 'mixed' || raw === 'shared-cookie' || raw === 'anonymous') {
    return raw;
  }
  throw new Error(`Invalid BotPolicy "${raw}"`);
}

function parseCoordsStrategy(raw: string): CoordsStrategy {
  if (raw === 'radius' || raw === 'hotspot' || raw === 'unique-chunk') {
    return raw;
  }
  throw new Error(`Invalid CoordsStrategy "${raw}"`);
}

function parseViewerOptions(raw: unknown): ViewerOptions {
  if (!isRecord(raw)) {
    throw new Error('Invalid ViewerOptions');
  }
  return {
    panArea: parseBounds(raw.panArea),
    viewportSide: readNumber(raw, 'viewportSide'),
    panAndQuery: readBoolean(raw, 'panAndQuery'),
    panIntervalMs: readNumber(raw, 'panIntervalMs'),
  };
}

function parseWorkerSlice(raw: unknown): WorkerSlice {
  if (!isRecord(raw)) {
    throw new Error('Invalid WorkerSlice');
  }
  return {
    workerIndex: readNumber(raw, 'workerIndex'),
    workerCount: readNumber(raw, 'workerCount'),
    targetUrl: readString(raw, 'targetUrl'),
    rampMs: readNumber(raw, 'rampMs'),
    botPolicy: parseBotPolicy(readString(raw, 'botPolicy')),
    coords: parseCoordsStrategy(readString(raw, 'coords')),
    radius: readNumber(raw, 'radius'),
    maxChunks: readNumber(raw, 'maxChunks'),
    totalBots: readNumber(raw, 'totalBots'),
    totalSpammers: readNumber(raw, 'totalSpammers'),
    totalReaders: readNumber(raw, 'totalReaders'),
    totalViewers: readNumber(raw, 'totalViewers'),
    sharedCookies: readStringArray(raw, 'sharedCookies'),
    viewer: parseViewerOptions(raw.viewer),
    sampleCap: readNumber(raw, 'sampleCap'),
  };
}

function parseLatencySnapshot(raw: unknown): LatencySnapshot {
  if (!isRecord(raw)) {
    throw new Error('Invalid LatencySnapshot');
  }
  return {
    count: readNumber(raw, 'count'),
    samples: readNumberArray(raw, 'samples'),
  };
}

function parseWorkerResult(raw: unknown): WorkerResult {
  if (!isRecord(raw)) {
    throw new Error('Invalid WorkerResult');
  }
  return {
    placed200: readNumber(raw, 'placed200'),
    rejected429: readNumber(raw, 'rejected429'),
    errors: readNumber(raw, 'errors'),
    chunkQueries: readNumber(raw, 'chunkQueries'),
    chunksReturned: readNumber(raw, 'chunksReturned'),
    viewportUpdates: readNumber(raw, 'viewportUpdates'),
    sseActivePeak: readNumber(raw, 'sseActivePeak'),
    sseEvents: readNumber(raw, 'sseEvents'),
    uniqueChunksTouched: readNumber(raw, 'uniqueChunksTouched'),
    writeLatencies: parseLatencySnapshot(raw.writeLatencies),
    readLatencies: parseLatencySnapshot(raw.readLatencies),
  };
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
  const durationSec = parseIntEnv(
    process.env.DURATION_SEC,
    defaults.durationSec,
    1,
    'DURATION_SEC',
  );
  const rawRampSec = parseIntEnv(process.env.RAMP_SEC, defaults.rampSec, 0, 'RAMP_SEC');
  return {
    targetUrl,
    mode: rawMode,
    profile,
    durationSec,
    rampSec: Math.min(rawRampSec, durationSec),
    bots: parseIntEnv(process.env.BOTS, defaults.bots, 0, 'BOTS'),
    spammers: parseIntEnv(process.env.SPAMMERS, defaults.spammers, 0, 'SPAMMERS'),
    readers: parseIntEnv(process.env.READERS, defaults.readers, 0, 'READERS'),
    viewers: parseIntEnv(process.env.VIEWERS, defaults.viewers, 0, 'VIEWERS'),
    radius: parseIntEnv(process.env.RADIUS, defaults.radius, 1, 'RADIUS'),
    cookies: parseIntEnv(process.env.COOKIES, defaults.cookies, 1, 'COOKIES'),
    maxChunks: parseIntEnv(process.env.MAX_CHUNKS, defaults.maxChunks, 0, 'MAX_CHUNKS'),
    workers: parseIntEnv(process.env.WORKERS, defaults.workers, 1, 'WORKERS'),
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

function rampDelayMs(spec: ActorSpec, rampMs: number): number {
  if (rampMs <= 0 || spec.totalCount <= 1) {
    return 0;
  }
  return Math.floor((spec.globalIndex / (spec.totalCount - 1)) * rampMs);
}

function stridedIndices(total: number, workerIndex: number, workerCount: number): number[] {
  const indices: number[] = [];
  for (let i = workerIndex; i < total; i += workerCount) {
    indices.push(i);
  }
  return indices;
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

function summarizeLatencies(snapshots: readonly LatencySnapshot[]): {
  count: number;
  summary: { p50: number; p95: number; p99: number };
} {
  let totalCount = 0;
  let totalSamples = 0;
  for (const snap of snapshots) {
    totalCount += snap.count;
    totalSamples += snap.samples.length;
  }
  if (totalSamples === 0) {
    return { count: totalCount, summary: { p50: 0, p95: 0, p99: 0 } };
  }

  const merged: number[] = [];
  for (const snap of snapshots) {
    if (snap.samples.length === 0 || snap.count === 0) {
      continue;
    }
    const targetQuota = Math.max(
      1,
      Math.round((snap.count / totalCount) * Math.min(totalSamples, MAX_LATENCY_SAMPLES)),
    );
    const take = Math.min(snap.samples.length, targetQuota);
    for (let i = 0; i < take; i++) {
      const sample = snap.samples[i];
      if (sample !== undefined) {
        merged.push(sample);
      }
    }
  }

  const sorted = merged.toSorted((a, b) => a - b);
  return {
    count: totalCount,
    summary: {
      p50: Number(percentile(sorted, 50).toFixed(1)),
      p95: Number(percentile(sorted, 95).toFixed(1)),
      p99: Number(percentile(sorted, 99).toFixed(1)),
    },
  };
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
  maxChunks: number,
  workerIndex: number,
  workerCount: number,
): { pickCoords: () => { x: number; y: number }; uniqueCount: () => number } {
  if (strategy === 'hotspot') {
    return {
      pickCoords: () => ({ x: randomInt(0, CHUNK_SIZE), y: randomInt(0, CHUNK_SIZE) }),
      uniqueCount: () => 0,
    };
  }
  if (strategy === 'unique-chunk') {
    const cap = maxChunks > 0 ? maxChunks : Number.MAX_SAFE_INTEGER;
    let cursor = 0;
    let touched = 0;
    const workerCapacity =
      maxChunks > 0
        ? Math.floor((maxChunks - 1 - workerIndex) / workerCount) +
          (workerIndex < maxChunks ? 1 : 0)
        : Number.MAX_SAFE_INTEGER;
    return {
      pickCoords: () => {
        const rawIdx = cursor * workerCount + workerIndex;
        cursor += 1;
        const idx = rawIdx % cap;
        if (touched < workerCapacity) {
          touched += 1;
        }
        const cx = UNIQUE_CHUNK_BASE + (idx % UNIQUE_CHUNK_ROW_WIDTH);
        const cy = UNIQUE_CHUNK_BASE + Math.floor(idx / UNIQUE_CHUNK_ROW_WIDTH);
        // Write the last pixel in the chunk so Redis BITFIELD allocates the full 8 KB buffer.
        return { x: cx * CHUNK_SIZE + CHUNK_SIZE - 1, y: cy * CHUNK_SIZE + CHUNK_SIZE - 1 };
      },
      uniqueCount: () => touched,
    };
  }
  return {
    pickCoords: () => ({ x: randomInt(-radius, radius), y: randomInt(-radius, radius) }),
    uniqueCount: () => 0,
  };
}

function pickRandomViewport(panArea: ViewportBounds, side: number): ViewportBounds {
  const maxStartCx = Math.max(panArea.minCx, panArea.maxCx - side + 1);
  const maxStartCy = Math.max(panArea.minCy, panArea.maxCy - side + 1);
  const minCx = randomInt(panArea.minCx, maxStartCx + 1);
  const minCy = randomInt(panArea.minCy, maxStartCy + 1);
  return {
    minCx,
    maxCx: Math.min(panArea.maxCx, minCx + side - 1),
    minCy,
    maxCy: Math.min(panArea.maxCy, minCy + side - 1),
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
  slice: WorkerSlice,
  pickCoords: () => { x: number; y: number },
): PainterOptions[] {
  const options: PainterOptions[] = [];

  if (slice.totalBots > 0) {
    const botIndices = stridedIndices(slice.totalBots, slice.workerIndex, slice.workerCount);
    const normalCount = Math.max(1, Math.round(slice.totalBots * 0.7));
    for (const globalIndex of botIndices) {
      if (slice.botPolicy === 'mixed') {
        options.push({
          globalIndex,
          totalCount: slice.totalBots,
          role: globalIndex < normalCount ? 'normal' : 'spammer',
          pickCoords,
        });
      } else {
        const fixedCookie =
          slice.botPolicy === 'shared-cookie'
            ? slice.sharedCookies[globalIndex % slice.sharedCookies.length]
            : undefined;
        options.push(
          fixedCookie !== undefined
            ? {
                globalIndex,
                totalCount: slice.totalBots,
                role: 'unthrottled',
                fixedCookie,
                pickCoords,
              }
            : { globalIndex, totalCount: slice.totalBots, role: 'unthrottled', pickCoords },
        );
      }
    }
  }

  if (slice.totalSpammers > 0 && slice.sharedCookies.length > 0) {
    const spammerIndices = stridedIndices(
      slice.totalSpammers,
      slice.workerIndex,
      slice.workerCount,
    );
    for (const globalIndex of spammerIndices) {
      const fixedCookie = slice.sharedCookies[globalIndex % slice.sharedCookies.length];
      options.push(
        fixedCookie !== undefined
          ? {
              globalIndex,
              totalCount: slice.totalSpammers,
              role: 'unthrottled',
              fixedCookie,
              pickCoords,
            }
          : { globalIndex, totalCount: slice.totalSpammers, role: 'unthrottled', pickCoords },
      );
    }
  }

  return options;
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
    const cx = READ_GRID_MIN_CX + (idx % READ_GRID_SIZE);
    const cy = READ_GRID_MIN_CX + Math.floor(idx / READ_GRID_SIZE);
    const res = await postPixel(
      targetUrl,
      {
        x: cx * CHUNK_SIZE,
        y: cy * CHUNK_SIZE,
        color: 1 + (Math.abs(cx + cy) % (PALETTE_SIZE - 1)),
      },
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
  rampMs: number,
  stats: SimulatorStats,
  signal: AbortSignal,
): Promise<void> {
  const startDelay = rampDelayMs(options, rampMs);
  if (startDelay > 0) {
    await sleep(startDelay, signal);
  }
  let cookie: string | null = options.fixedCookie ?? null;
  const persistCookie = options.role === 'normal' || options.role === 'spammer';
  if (persistCookie && startDelay === 0) {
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
        AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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
  spec: ActorSpec,
  rampMs: number,
  stats: SimulatorStats,
  signal: AbortSignal,
): Promise<void> {
  const startDelay = rampDelayMs(spec, rampMs);
  if (startDelay > 0) {
    await sleep(startDelay, signal);
  }

  const knownCache = new Map<string, number>();
  let iteration = 0;

  /* oxlint-disable no-await-in-loop -- reader issues sequential chunk queries by design */
  while (!signal.aborted) {
    const bounds = pickRandomViewport(WORLD_8X8, READ_VIEWPORT_SIDE);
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
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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

async function runViewportPanner(
  targetUrl: string,
  cookie: string,
  options: ViewerOptions,
  state: { clientId: string | null; bounds: ViewportBounds },
  stats: SimulatorStats,
  signal: AbortSignal,
): Promise<void> {
  const minInterval = Math.max(1_000, Math.floor(options.panIntervalMs * 0.7));
  const maxInterval = Math.max(minInterval + 1, Math.floor(options.panIntervalMs * 1.3));
  /* oxlint-disable no-await-in-loop -- sequential pan loop prevents overlapping viewport PUTs */
  while (!signal.aborted) {
    await sleep(randomInt(minInterval, maxInterval), signal);
    if (signal.aborted || !state.clientId) {
      continue;
    }
    const nextBounds = pickRandomViewport(options.panArea, options.viewportSide);
    state.bounds = nextBounds;
    try {
      const vpRes = await fetch(`${targetUrl}/api/stream/${state.clientId}/viewport`, {
        method: 'PUT',
        headers: { ...JSON_HEADERS, cookie },
        body: JSON.stringify(nextBounds),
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
  }
  /* oxlint-enable no-await-in-loop */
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
  spec: ActorSpec,
  rampMs: number,
  options: ViewerOptions,
  stats: SimulatorStats,
  signal: AbortSignal,
): Promise<void> {
  const startDelay = rampDelayMs(spec, rampMs);
  if (startDelay > 0) {
    await sleep(startDelay, signal);
  }

  const state: { clientId: string | null; bounds: ViewportBounds } = {
    clientId: null,
    bounds: pickRandomViewport(options.panArea, options.viewportSide),
  };

  /* oxlint-disable no-await-in-loop -- SSE viewer reconnects and reads stream chunks sequentially */
  while (!signal.aborted) {
    const connAbort = new AbortController();
    const onOuterAbort = (): void => {
      connAbort.abort();
    };
    signal.addEventListener('abort', onOuterAbort, { once: true });
    let pannerTask: Promise<void> | null = null;
    let countedActive = false;
    state.clientId = null;

    try {
      const { minCx, maxCx, minCy, maxCy } = state.bounds;
      const res = await fetch(
        `${targetUrl}/api/stream?minCx=${minCx}&maxCx=${maxCx}&minCy=${minCy}&maxCy=${maxCy}`,
        { signal: connAbort.signal },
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
          signal: connAbort.signal,
        });
        await queryRes.arrayBuffer();
        if (queryRes.status === 200) {
          stats.chunkQueries += 1;
        } else {
          stats.errors += 1;
        }
        if (cookie && options.panIntervalMs > 0) {
          pannerTask = runViewportPanner(
            targetUrl,
            cookie,
            options,
            state,
            stats,
            connAbort.signal,
          );
        }
      }

      const reader = res.body.getReader();
      const onReaderAbort = (): void => {
        void reader.cancel().catch(() => undefined);
      };
      connAbort.signal.addEventListener('abort', onReaderAbort, { once: true });
      const decoder = new TextDecoder();
      let buffer = '';

      try {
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
      } finally {
        connAbort.signal.removeEventListener('abort', onReaderAbort);
        await reader.cancel().catch(() => undefined);
      }
    } catch {
      if (signal.aborted) {
        return;
      }
      stats.errors += 1;
      await sleep(500, signal);
    } finally {
      connAbort.abort();
      signal.removeEventListener('abort', onOuterAbort);
      if (pannerTask !== null) {
        await pannerTask;
      }
      if (countedActive) {
        stats.sseActiveCurrent -= 1;
      }
    }
  }
  /* oxlint-enable no-await-in-loop */
}

async function runSlice(slice: WorkerSlice, signal: AbortSignal): Promise<WorkerResult> {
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
    writeLatencies: new LatencyTracker(slice.sampleCap),
    readLatencies: new LatencyTracker(slice.sampleCap),
  };

  const coordPicker = createCoordPicker(
    slice.coords,
    slice.radius,
    slice.maxChunks,
    slice.workerIndex,
    slice.workerCount,
  );
  const painterOptions = buildPainterOptions(slice, coordPicker.pickCoords);
  const readerIndices = stridedIndices(slice.totalReaders, slice.workerIndex, slice.workerCount);
  const viewerIndices = stridedIndices(slice.totalViewers, slice.workerIndex, slice.workerCount);

  const actorsDone = Promise.allSettled([
    ...painterOptions.map((opts) =>
      runPainterBot(slice.targetUrl, opts, slice.rampMs, stats, signal),
    ),
    ...readerIndices.map((globalIndex) =>
      runChunkReader(
        slice.targetUrl,
        { globalIndex, totalCount: slice.totalReaders },
        slice.rampMs,
        stats,
        signal,
      ),
    ),
    ...viewerIndices.map((globalIndex) =>
      runSseViewer(
        slice.targetUrl,
        { globalIndex, totalCount: slice.totalViewers },
        slice.rampMs,
        slice.viewer,
        stats,
        signal,
      ),
    ),
  ]);

  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  const abortGrace = new Promise<void>((resolve) => {
    const arm = (): void => {
      graceTimer = setTimeout(resolve, 1_500);
      graceTimer.unref();
    };
    if (signal.aborted) {
      arm();
    } else {
      signal.addEventListener('abort', arm, { once: true });
    }
  });

  await Promise.race([actorsDone, abortGrace]);
  if (graceTimer !== null) {
    clearTimeout(graceTimer);
  }

  return {
    placed200: stats.placed200,
    rejected429: stats.rejected429,
    errors: stats.errors,
    chunkQueries: stats.chunkQueries,
    chunksReturned: stats.chunksReturned,
    viewportUpdates: stats.viewportUpdates,
    sseActivePeak: stats.sseActivePeak,
    sseEvents: stats.sseEvents,
    uniqueChunksTouched: coordPicker.uniqueCount(),
    writeLatencies: stats.writeLatencies.snapshot(),
    readLatencies: stats.readLatencies.snapshot(),
  };
}

function spawnWorker(slice: WorkerSlice, stopSignal: AbortSignal): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: slice });
    let settled = false;

    const cleanup = (): void => {
      stopSignal.removeEventListener('abort', onStop);
    };

    const onStop = (): void => {
      /* oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads Worker.postMessage has no targetOrigin */
      worker.postMessage('stop');
    };
    if (stopSignal.aborted) {
      onStop();
    } else {
      stopSignal.addEventListener('abort', onStop, { once: true });
    }

    worker.on('message', (msg: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      try {
        resolve(parseWorkerResult(msg));
      } catch (err) {
        reject(err);
      } finally {
        void worker.terminate();
      }
    });
    worker.on('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    });
    worker.on('exit', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new Error(`Simulator worker ${slice.workerIndex} exited early with code ${code}`));
    });
  });
}

async function runWorkerMain(): Promise<void> {
  const port = parentPort;
  if (!port) {
    throw new Error('Worker thread missing parentPort');
  }
  const slice = parseWorkerSlice(workerData);
  const controller = new AbortController();
  setMaxListeners(0, controller.signal);
  port.on('message', (msg: unknown) => {
    if (msg === 'stop') {
      controller.abort();
    }
  });
  const result = await runSlice(slice, controller.signal);
  port.postMessage(result);
  port.close();
}

async function main(): Promise<void> {
  const config = loadSimulatorConfig();
  const { profile, targetUrl } = config;
  const totalActors = config.bots + config.spammers + config.readers + config.viewers;
  const workerCount = Math.min(config.workers, Math.max(1, totalActors));
  const needsSharedCookies =
    (profile.botPolicy === 'shared-cookie' && config.bots > 0) || config.spammers > 0;

  const controller = new AbortController();
  setMaxListeners(0, controller.signal);
  const stop = (): void => {
    controller.abort();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const [sharedCookies] = await Promise.all([
    needsSharedCookies
      ? mintCookies(targetUrl, config.cookies, controller.signal)
      : Promise.resolve<string[]>([]),
    config.readers > 0 ? seedReadGrid(targetUrl, controller.signal) : Promise.resolve(),
  ]);
  if (controller.signal.aborted) {
    return;
  }

  const slices: WorkerSlice[] = Array.from({ length: workerCount }, (_, workerIndex) => ({
    workerIndex,
    workerCount,
    targetUrl,
    rampMs: config.rampSec * 1_000,
    botPolicy: profile.botPolicy,
    coords: profile.coords,
    radius: config.radius,
    maxChunks: config.maxChunks,
    totalBots: config.bots,
    totalSpammers: config.spammers,
    totalReaders: config.readers,
    totalViewers: config.viewers,
    sharedCookies,
    viewer: profile.viewer,
    sampleCap: Math.max(1_000, Math.floor(MAX_LATENCY_SAMPLES / workerCount)),
  }));

  const startedAt = performance.now();
  const timeout = setTimeout(stop, config.durationSec * 1_000);
  timeout.unref();

  const results =
    workerCount === 1
      ? [
          await runSlice(
            slices[0] ??
              (() => {
                throw new Error('Missing slice');
              })(),
            controller.signal,
          ),
        ]
      : await Promise.all(slices.map((slice) => spawnWorker(slice, controller.signal)));
  clearTimeout(timeout);

  const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1_000);
  let placed200 = 0;
  let rejected429 = 0;
  let errors = 0;
  let chunkQueries = 0;
  let chunksReturned = 0;
  let viewportUpdates = 0;
  let ssePeakConnected = 0;
  let sseEventsReceived = 0;
  let uniqueChunksTargeted = 0;
  const writeSnapshots: LatencySnapshot[] = [];
  const readSnapshots: LatencySnapshot[] = [];

  for (const res of results) {
    placed200 += res.placed200;
    rejected429 += res.rejected429;
    errors += res.errors;
    chunkQueries += res.chunkQueries;
    chunksReturned += res.chunksReturned;
    viewportUpdates += res.viewportUpdates;
    ssePeakConnected += res.sseActivePeak;
    sseEventsReceived += res.sseEvents;
    uniqueChunksTargeted += res.uniqueChunksTouched;
    writeSnapshots.push(res.writeLatencies);
    readSnapshots.push(res.readLatencies);
  }

  const totalRequests = placed200 + rejected429 + chunkQueries + viewportUpdates;
  const writeLatency = summarizeLatencies(writeSnapshots);
  const readLatency = summarizeLatencies(readSnapshots);

  const summary = {
    mode: config.mode,
    workers: workerCount,
    rampSec: config.rampSec,
    elapsedSec: Number(elapsedSec.toFixed(2)),
    totalRequests,
    rps: Number((totalRequests / elapsedSec).toFixed(1)),
    placed200,
    rejected429,
    chunkQueries,
    chunksReturned,
    viewportUpdates,
    ssePeakConnected,
    sseEventsReceived,
    errors,
    ...(uniqueChunksTargeted > 0 ? { uniqueChunksTargeted } : {}),
    ...(writeLatency.count > 0 ? { writeLatencyMs: writeLatency.summary } : {}),
    ...(readLatency.count > 0 ? { readLatencyMs: readLatency.summary } : {}),
  };

  console.log(JSON.stringify(summary, null, 2));

  if (profile.strictExit) {
    if (errors > 0 || placed200 === 0) {
      process.exitCode = 1;
    }
  } else if (totalRequests === 0 && ssePeakConnected === 0) {
    process.exitCode = 1;
  }
}

if (isMainThread) {
  await main();
} else {
  await runWorkerMain();
}
