export interface PendingPixel {
  readonly seq: number;
  readonly x: number;
  readonly y: number;
  readonly cx: number;
  readonly cy: number;
  readonly prevColor: number;
  readonly color: number;
  readonly baseVer: number;
}

export function pixelKey(x: number, y: number): string {
  return `${x},${y}`;
}

export interface PendingPixelTracker {
  readonly size: number;
  record(
    x: number,
    y: number,
    cx: number,
    cy: number,
    prevColor: number,
    color: number,
    baseVer: number,
  ): PendingPixel;
  confirm(x: number, y: number, seq: number): void;
  rollback(x: number, y: number, seq: number): PendingPixel | null;
  onSsePixel(x: number, y: number, ver: number): void;
  reconcileChunk(cx: number, cy: number, chunkVer: number): PendingPixel[];
  clear(): void;
}

export function createPendingPixelTracker(): PendingPixelTracker {
  const pending = new Map<string, PendingPixel>();
  let nextSeq = 0;

  function record(
    x: number,
    y: number,
    cx: number,
    cy: number,
    prevColor: number,
    color: number,
    baseVer: number,
  ): PendingPixel {
    const key = pixelKey(x, y);
    const existing = pending.get(key);
    const entry: PendingPixel = {
      seq: ++nextSeq,
      x,
      y,
      cx,
      cy,
      prevColor: existing ? existing.prevColor : prevColor,
      color,
      baseVer: existing ? existing.baseVer : baseVer,
    };
    pending.set(key, entry);
    return entry;
  }

  function confirm(x: number, y: number, seq: number): void {
    const key = pixelKey(x, y);
    if (pending.get(key)?.seq === seq) {
      pending.delete(key);
    }
  }

  function rollback(x: number, y: number, seq: number): PendingPixel | null {
    const key = pixelKey(x, y);
    const entry = pending.get(key);
    if (!entry || entry.seq !== seq) {
      return null;
    }
    pending.delete(key);
    return entry;
  }

  function onSsePixel(x: number, y: number, ver: number): void {
    const key = pixelKey(x, y);
    const entry = pending.get(key);
    if (entry && ver > entry.baseVer) {
      pending.delete(key);
    }
  }

  function reconcileChunk(cx: number, cy: number, chunkVer: number): PendingPixel[] {
    const preserved: PendingPixel[] = [];
    for (const [key, entry] of pending) {
      if (entry.cx !== cx || entry.cy !== cy) {
        continue;
      }
      if (chunkVer > entry.baseVer) {
        pending.delete(key);
      } else {
        preserved.push(entry);
      }
    }
    return preserved;
  }

  function clear(): void {
    pending.clear();
  }

  return {
    get size() {
      return pending.size;
    },
    record,
    confirm,
    rollback,
    onSsePixel,
    reconcileChunk,
    clear,
  };
}
