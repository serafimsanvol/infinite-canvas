import { randomInt } from 'node:crypto';
import http2, { type ClientHttp2Session, type ClientHttp2Stream } from 'node:http2';
import { parentPort, workerData } from 'node:worker_threads';
import { sseInitEventSchema, type ViewportBounds } from '@infinite-canvas/shared';

export interface ScaleWorkerConfig {
  readonly targetUrl: string;
  readonly viewers: number;
  readonly streamsPerSession: number;
  readonly rampMs: number;
  readonly hotspotPct: number;
  readonly spreadHalfGrid: number;
  readonly panIntervalMs: number;
}

export interface ScaleWorkerStats {
  sseActiveCurrent: number;
  sseActivePeak: number;
  sseFrames: number;
  sseEvents: number;
  viewportUpdates: number;
  viewportNotFound404: number;
  errors: number;
}

interface ViewerState {
  readonly isHotspot: boolean;
  bounds: ViewportBounds;
  clientId: string | null;
  cookieHeader: string | null;
  countedActive: boolean;
  stream: ClientHttp2Stream | null;
}

function isScaleWorkerConfig(value: unknown): value is ScaleWorkerConfig {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  return (
    'targetUrl' in value &&
    typeof value.targetUrl === 'string' &&
    'viewers' in value &&
    typeof value.viewers === 'number' &&
    'streamsPerSession' in value &&
    typeof value.streamsPerSession === 'number' &&
    'rampMs' in value &&
    typeof value.rampMs === 'number' &&
    'hotspotPct' in value &&
    typeof value.hotspotPct === 'number' &&
    'spreadHalfGrid' in value &&
    typeof value.spreadHalfGrid === 'number' &&
    'panIntervalMs' in value &&
    typeof value.panIntervalMs === 'number'
  );
}

function pickInitialBounds(isHotspot: boolean, spreadHalfGrid: number): ViewportBounds {
  if (isHotspot) {
    return { minCx: 0, maxCx: 0, minCy: 0, maxCy: 0 };
  }
  const minCx = randomInt(-spreadHalfGrid, spreadHalfGrid);
  const minCy = randomInt(-spreadHalfGrid, spreadHalfGrid);
  return { minCx, maxCx: minCx + 1, minCy, maxCy: minCy + 1 };
}

function pickPannedBounds(
  current: ViewportBounds,
  isHotspot: boolean,
  spreadHalfGrid: number,
): ViewportBounds {
  if (isHotspot) {
    // Keep chunk 0:0 inside the viewport while exercising PUT /viewport updates.
    const shiftX = randomInt(-1, 1);
    const shiftY = randomInt(-1, 1);
    return { minCx: shiftX, maxCx: shiftX + 1, minCy: shiftY, maxCy: shiftY + 1 };
  }
  const dx = randomInt(-1, 2);
  const dy = randomInt(-1, 2);
  const minCx = Math.max(-spreadHalfGrid, Math.min(spreadHalfGrid - 1, current.minCx + dx));
  const minCy = Math.max(-spreadHalfGrid, Math.min(spreadHalfGrid - 1, current.minCy + dy));
  return { minCx, maxCx: minCx + 1, minCy, maxCy: minCy + 1 };
}

function extractH2Cookies(raw: string | string[] | undefined): string | null {
  if (!raw) {
    return null;
  }
  const list = Array.isArray(raw) ? raw : [raw];
  const pairs: string[] = [];
  for (const item of list) {
    const pair = item.split(';')[0]?.trim();
    if (pair) {
      pairs.push(pair);
    }
  }
  return pairs.length > 0 ? pairs.join('; ') : null;
}

function countDataLines(frame: string): number {
  let count = 0;
  for (const line of frame.split('\n')) {
    if (line.startsWith('data: ')) {
      count += 1;
    }
  }
  return count;
}

function parseInitClientId(frame: string): string | null {
  const dataLine = frame.split('\n')[1] ?? '';
  if (!dataLine.startsWith('data: ')) {
    return null;
  }
  try {
    const parsed = sseInitEventSchema.safeParse(JSON.parse(dataLine.slice('data: '.length)));
    return parsed.success ? parsed.data.clientId : null;
  } catch {
    return null;
  }
}

function runWorker(config: ScaleWorkerConfig): void {
  const port = parentPort;
  if (!port) {
    return;
  }

  const stats: ScaleWorkerStats = {
    sseActiveCurrent: 0,
    sseActivePeak: 0,
    sseFrames: 0,
    sseEvents: 0,
    viewportUpdates: 0,
    viewportNotFound404: 0,
    errors: 0,
  };

  let stopping = false;
  const sessions: ClientHttp2Session[] = [];
  const sessionViewers: ViewerState[][] = [];
  const pendingTimers = new Set<NodeJS.Timeout>();

  const schedule = (ms: number, fn: () => void): void => {
    if (stopping) {
      return;
    }
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      if (!stopping) {
        fn();
      }
    }, ms);
    timer.unref();
    pendingTimers.add(timer);
  };

  const sessionCount = Math.max(1, Math.ceil(config.viewers / config.streamsPerSession));

  const createSession = (sessionIdx: number): ClientHttp2Session => {
    const session = http2.connect(config.targetUrl);
    session.setMaxListeners(0);
    session.on('error', () => {
      if (!stopping) {
        stats.errors += 1;
      }
    });
    session.on('close', () => {
      if (stopping) {
        return;
      }
      schedule(500 + randomInt(0, 500), () => {
        if (stopping) {
          return;
        }
        const replacement = createSession(sessionIdx);
        sessions[sessionIdx] = replacement;
        const viewers = sessionViewers[sessionIdx] ?? [];
        for (const viewer of viewers) {
          if (viewer.stream === null) {
            openViewerStream(sessionIdx, viewer);
          }
        }
      });
    });
    return session;
  };

  const sendViewportUpdate = (sessionIdx: number, viewer: ViewerState): void => {
    if (stopping || !viewer.clientId || !viewer.cookieHeader) {
      return;
    }
    const session = sessions[sessionIdx];
    if (!session || session.closed || session.destroyed) {
      return;
    }

    const nextBounds = pickPannedBounds(viewer.bounds, viewer.isHotspot, config.spreadHalfGrid);
    const body = JSON.stringify(nextBounds);

    let req: ClientHttp2Stream;
    try {
      req = session.request({
        ':method': 'PUT',
        ':path': `/api/stream/${encodeURIComponent(viewer.clientId)}/viewport`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        cookie: viewer.cookieHeader,
      });
    } catch {
      stats.errors += 1;
      return;
    }

    req.on('response', (headers) => {
      const status = headers[':status'] ?? 0;
      if (status === 204) {
        viewer.bounds = nextBounds;
        stats.viewportUpdates += 1;
      } else if (status === 404) {
        stats.viewportNotFound404 += 1;
        stats.errors += 1;
      } else {
        stats.errors += 1;
      }
    });
    req.on('error', () => {
      if (!stopping) {
        stats.errors += 1;
      }
    });
    req.resume();
    req.end(body);
  };

  const openViewerStream = (sessionIdx: number, viewer: ViewerState): void => {
    if (stopping) {
      return;
    }
    const session = sessions[sessionIdx];
    if (!session || session.closed || session.destroyed) {
      schedule(300 + randomInt(0, 400), () => openViewerStream(sessionIdx, viewer));
      return;
    }

    const { minCx, maxCx, minCy, maxCy } = viewer.bounds;
    let stream: ClientHttp2Stream;
    try {
      stream = session.request({
        ':method': 'GET',
        ':path': `/api/stream?minCx=${minCx}&maxCx=${maxCx}&minCy=${minCy}&maxCy=${maxCy}`,
        ...(viewer.cookieHeader ? { cookie: viewer.cookieHeader } : {}),
      });
    } catch {
      stats.errors += 1;
      schedule(500 + randomInt(0, 500), () => openViewerStream(sessionIdx, viewer));
      return;
    }

    viewer.stream = stream;
    viewer.clientId = null;
    let buffer = '';
    let streamOk = false;

    stream.setEncoding('utf8');

    stream.on('response', (headers) => {
      const status = headers[':status'] ?? 0;
      if (status !== 200) {
        stats.errors += 1;
        stream.close();
        return;
      }
      streamOk = true;
      const cookie = extractH2Cookies(headers['set-cookie']);
      if (cookie) {
        viewer.cookieHeader = cookie;
      }
    });

    stream.on('data', (chunk: string) => {
      if (!streamOk || stopping) {
        return;
      }
      buffer += chunk;
      let idx = buffer.indexOf('\n\n');
      while (idx !== -1) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (frame.startsWith('event: init\n')) {
          const id = parseInitClientId(frame);
          if (id) {
            viewer.clientId = id;
            if (!viewer.countedActive) {
              viewer.countedActive = true;
              stats.sseActiveCurrent += 1;
              if (stats.sseActiveCurrent > stats.sseActivePeak) {
                stats.sseActivePeak = stats.sseActiveCurrent;
              }
            }
          } else {
            stats.errors += 1;
          }
        } else if (frame.startsWith('data: ')) {
          stats.sseFrames += 1;
          stats.sseEvents += countDataLines(frame);
        }
        idx = buffer.indexOf('\n\n');
      }
    });

    const onEnd = (): void => {
      if (viewer.stream !== stream) {
        return;
      }
      viewer.stream = null;
      viewer.clientId = null;
      if (viewer.countedActive) {
        viewer.countedActive = false;
        stats.sseActiveCurrent -= 1;
      }
      if (!stopping) {
        schedule(500 + randomInt(0, 1_500), () => openViewerStream(sessionIdx, viewer));
      }
    };

    stream.on('error', () => {
      if (!stopping) {
        stats.errors += 1;
      }
      onEnd();
    });
    stream.on('close', onEnd);
  };

  for (let s = 0; s < sessionCount; s++) {
    sessions.push(createSession(s));
    sessionViewers.push([]);
  }

  // Spread viewer opens across rampMs in batches to avoid a single-tick burst.
  const openSteps = Math.max(1, Math.min(200, Math.floor(config.rampMs / 50)));
  const stepDelayMs = openSteps > 1 ? Math.floor(config.rampMs / openSteps) : 0;

  for (let i = 0; i < config.viewers; i++) {
    const sessionIdx = i % sessionCount;
    const isHotspot = randomInt(0, 100) < config.hotspotPct;
    const viewer: ViewerState = {
      isHotspot,
      bounds: pickInitialBounds(isHotspot, config.spreadHalfGrid),
      clientId: null,
      cookieHeader: null,
      countedActive: false,
      stream: null,
    };
    sessionViewers[sessionIdx]?.push(viewer);

    const delayMs = openSteps > 1 ? Math.floor((i * openSteps) / config.viewers) * stepDelayMs : 0;
    if (delayMs === 0) {
      openViewerStream(sessionIdx, viewer);
    } else {
      schedule(delayMs, () => openViewerStream(sessionIdx, viewer));
    }
  }

  // Periodic viewport pans distributed evenly across active viewers.
  let panTimer: NodeJS.Timeout | null = null;
  if (config.panIntervalMs > 0 && config.viewers > 0) {
    const panTickMs = 500;
    const ticksPerCycle = Math.max(1, Math.round(config.panIntervalMs / panTickMs));
    const pansPerTick = Math.max(1, Math.ceil(config.viewers / ticksPerCycle));
    let panCursor = 0;
    const flatViewers: Array<{ sessionIdx: number; viewer: ViewerState }> = [];
    for (let s = 0; s < sessionViewers.length; s++) {
      const list = sessionViewers[s];
      if (!list) {
        continue;
      }
      for (const viewer of list) {
        flatViewers.push({ sessionIdx: s, viewer });
      }
    }

    panTimer = setInterval(() => {
      if (stopping || flatViewers.length === 0) {
        return;
      }
      for (let k = 0; k < pansPerTick; k++) {
        const entry = flatViewers[panCursor % flatViewers.length];
        panCursor = (panCursor + 1) % flatViewers.length;
        if (entry?.viewer.clientId) {
          sendViewportUpdate(entry.sessionIdx, entry.viewer);
        }
      }
    }, panTickMs);
    panTimer.unref();
  }

  const progressTimer = setInterval(() => {
    if (!stopping) {
      port.postMessage({ type: 'progress', stats: { ...stats } });
    }
  }, 2_000);
  progressTimer.unref();

  port.on('message', (msg: unknown) => {
    if (typeof msg !== 'object' || msg === null || !('type' in msg) || msg.type !== 'stop') {
      return;
    }
    if (stopping) {
      return;
    }
    stopping = true;
    clearInterval(progressTimer);
    if (panTimer !== null) {
      clearInterval(panTimer);
      panTimer = null;
    }
    for (const timer of pendingTimers) {
      clearTimeout(timer);
    }
    pendingTimers.clear();

    for (const session of sessions) {
      if (!session.destroyed) {
        session.destroy();
      }
    }
    port.postMessage({ type: 'done', stats: { ...stats } });
    port.close();
  });
}

if (isScaleWorkerConfig(workerData)) {
  runWorker(workerData);
}
