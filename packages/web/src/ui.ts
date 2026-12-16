import { INT32_MAX, INT32_MIN, PALETTE } from '@infinite-canvas/shared';
import type { ConnectionState } from './network.ts';
import { DEFAULT_ZOOM, clamp, clampZoom, type CameraState } from './renderer.ts';

const NOTICE_DURATION_MS = 4_000;

const CONNECTION_LABELS: Record<ConnectionState, string> = {
  connecting: 'Connecting',
  connected: 'Live',
  reconnecting: 'Reconnecting',
};

export function requireEl<T extends Element>(
  id: string,
  ctor: abstract new (...args: never[]) => T,
): T {
  const el = document.getElementById(id);
  if (!(el instanceof ctor)) {
    throw new Error(`Missing required element #${id}`);
  }
  return el;
}

export function parseInt32Input(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < INT32_MIN || value > INT32_MAX) {
    return null;
  }
  return value === 0 ? 0 : value;
}

function formatZoomNumber(zoom: number): string {
  const rounded = Math.round(zoom * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function formatCameraHash(camera: Readonly<CameraState>): string {
  const x = clamp(Math.round(camera.x), INT32_MIN, INT32_MAX);
  const y = clamp(Math.round(camera.y), INT32_MIN, INT32_MAX);
  return `#${x},${y},${formatZoomNumber(camera.zoom)}`;
}

export function parseCameraHash(hash: string, minZoom: number): CameraState | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  const parts = raw.split(',');
  if (raw.length === 0 || parts.length < 2 || parts.length > 3) {
    return null;
  }

  const x = parseInt32Input(parts[0] ?? '');
  const y = parseInt32Input(parts[1] ?? '');
  if (x === null || y === null) {
    return null;
  }

  let zoom = clampZoom(DEFAULT_ZOOM, minZoom);
  if (parts[2] !== undefined) {
    const trimmedZ = parts[2].trim();
    const parsedZ = Number(trimmedZ);
    if (trimmedZ.length === 0 || !Number.isFinite(parsedZ) || parsedZ <= 0) {
      return null;
    }
    zoom = clampZoom(parsedZ, minZoom);
  }

  return { x, y, zoom };
}

export interface HudOptions {
  initialColor: number;
  onSelectColor: (color: number) => void;
  onJump: (x: number, y: number) => void;
}

export function initHud({ initialColor, onSelectColor, onJump }: HudOptions) {
  const paletteEl = requireEl('palette', HTMLElement);
  const coordsEl = requireEl('coords', HTMLElement);
  const zoomEl = requireEl('zoom', HTMLElement);
  const jumpFormEl = requireEl('jump-form', HTMLFormElement);
  const jumpXEl = requireEl('jump-x', HTMLInputElement);
  const jumpYEl = requireEl('jump-y', HTMLInputElement);
  const jumpErrorEl = requireEl('jump-error', HTMLElement);
  const sseStatusEl = requireEl('sse-status', HTMLElement);
  const sseLabelEl = requireEl('sse-label', HTMLElement);
  const cooldownEl = requireEl('cooldown', HTMLElement);
  const noticeEl = requireEl('notice', HTMLElement);

  let cooldownTimer: number | null = null;
  let cooldownDeadline = 0;
  let noticeTimer: number | null = null;

  const buttons = PALETTE.map((hex, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'swatch';
    button.role = 'radio';
    button.style.backgroundColor = hex;
    button.setAttribute('aria-label', `Color ${index} (${hex})`);
    button.setAttribute('aria-checked', String(index === initialColor));
    button.addEventListener('click', () => {
      onSelectColor(index);
      for (let i = 0; i < buttons.length; i++) {
        buttons[i]?.setAttribute('aria-checked', String(i === index));
      }
    });
    paletteEl.append(button);
    return button;
  });

  function clearJumpError(): void {
    jumpXEl.classList.remove('jump-input--invalid');
    jumpYEl.classList.remove('jump-input--invalid');
    jumpErrorEl.textContent = '';
  }

  function clearCooldown(): void {
    if (cooldownTimer !== null) {
      window.clearInterval(cooldownTimer);
      cooldownTimer = null;
    }
    cooldownDeadline = 0;
    cooldownEl.textContent = '';
    cooldownEl.classList.remove('cooldown--error');
  }

  function clearNoticeTimer(): void {
    if (noticeTimer !== null) {
      window.clearTimeout(noticeTimer);
      noticeTimer = null;
    }
  }

  jumpXEl.addEventListener('input', clearJumpError);
  jumpYEl.addEventListener('input', clearJumpError);

  jumpFormEl.addEventListener('submit', (event) => {
    event.preventDefault();
    const x = parseInt32Input(jumpXEl.value);
    const y = parseInt32Input(jumpYEl.value);
    jumpXEl.classList.toggle('jump-input--invalid', x === null);
    jumpYEl.classList.toggle('jump-input--invalid', y === null);

    if (x === null || y === null) {
      jumpErrorEl.textContent = 'Enter int32 coords';
      return;
    }

    jumpErrorEl.textContent = '';
    jumpXEl.value = String(x);
    jumpYEl.value = String(y);
    onJump(x, y);
  });

  return {
    setCoords(x: number, y: number): void {
      coordsEl.textContent = `(${x}, ${y})`;
    },
    setZoom(zoom: number): void {
      zoomEl.textContent = `${formatZoomNumber(zoom)}×`;
    },
    setJumpInputs(x: number, y: number): void {
      if (document.activeElement === jumpXEl || document.activeElement === jumpYEl) {
        return;
      }
      jumpXEl.value = String(Math.round(x));
      jumpYEl.value = String(Math.round(y));
      clearJumpError();
    },
    setConnectionState(state: ConnectionState): void {
      sseStatusEl.dataset.state = state;
      sseLabelEl.textContent = CONNECTION_LABELS[state];
    },
    isCoolingDown(): boolean {
      return cooldownDeadline > performance.now();
    },
    startCooldown(durationMs: number, isError: boolean): void {
      clearCooldown();
      if (durationMs <= 0) {
        return;
      }
      cooldownDeadline = performance.now() + durationMs;
      cooldownEl.classList.toggle('cooldown--error', isError);

      const tick = (): void => {
        const remainingMs = cooldownDeadline - performance.now();
        if (remainingMs <= 0) {
          clearCooldown();
          return;
        }
        cooldownEl.textContent = `Cooldown ${(remainingMs / 1000).toFixed(1)}s`;
      };

      tick();
      cooldownTimer = window.setInterval(tick, 100);
    },
    showNotice(message: string): void {
      clearNoticeTimer();
      noticeEl.textContent = message;
      if (message.length > 0) {
        noticeTimer = window.setTimeout(() => {
          noticeTimer = null;
          noticeEl.textContent = '';
        }, NOTICE_DURATION_MS);
      }
    },
    destroy(): void {
      clearCooldown();
      clearNoticeTimer();
    },
  };
}
