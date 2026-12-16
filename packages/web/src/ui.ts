import { PALETTE } from '@infinite-canvas/shared';
import type { ConnectionState } from './network.ts';
import { formatZoomLabel, parseInt32Input } from './renderer.ts';

export interface HudElements {
  paletteEl: HTMLElement;
  coordsEl: HTMLElement;
  zoomEl: HTMLElement;
  jumpFormEl: HTMLFormElement;
  jumpXEl: HTMLInputElement;
  jumpYEl: HTMLInputElement;
  jumpErrorEl: HTMLElement;
  sseStatusEl: HTMLElement;
  sseLabelEl: HTMLElement;
  cooldownEl: HTMLElement;
  noticeEl: HTMLElement;
}

export interface HudOptions extends HudElements {
  initialColor: number;
  onSelectColor: (color: number) => void;
  onJump: (x: number, y: number) => void;
}

export interface Hud {
  setCoords(x: number, y: number): void;
  setZoom(zoom: number): void;
  setJumpInputs(x: number, y: number): void;
  setConnectionState(state: ConnectionState): void;
  setCooldown(message: string, isError?: boolean): void;
  setNotice(message: string): void;
}

const CONNECTION_LABELS: Record<ConnectionState, string> = {
  connecting: 'Connecting',
  connected: 'Live',
  reconnecting: 'Reconnecting',
};

export function initHud(options: HudOptions): Hud {
  const {
    paletteEl,
    coordsEl,
    zoomEl,
    jumpFormEl,
    jumpXEl,
    jumpYEl,
    jumpErrorEl,
    sseStatusEl,
    sseLabelEl,
    cooldownEl,
    noticeEl,
    initialColor,
    onSelectColor,
    onJump,
  } = options;

  const buttons: HTMLButtonElement[] = [];

  for (let i = 0; i < PALETTE.length; i++) {
    const hex = PALETTE[i];
    if (!hex) {
      continue;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'swatch';
    button.role = 'radio';
    button.style.backgroundColor = hex;
    button.setAttribute('aria-label', `Color ${i} (${hex})`);
    button.setAttribute('aria-checked', String(i === initialColor));
    button.addEventListener('click', () => {
      onSelectColor(i);
      for (let j = 0; j < buttons.length; j++) {
        buttons[j]?.setAttribute('aria-checked', String(j === i));
      }
    });
    buttons.push(button);
    paletteEl.append(button);
  }

  function clearJumpError(): void {
    jumpXEl.classList.remove('jump-input--invalid');
    jumpYEl.classList.remove('jump-input--invalid');
    jumpErrorEl.textContent = '';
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

  function setCoords(x: number, y: number): void {
    coordsEl.textContent = `(${x}, ${y})`;
  }

  function setZoom(zoom: number): void {
    zoomEl.textContent = formatZoomLabel(zoom);
  }

  function setJumpInputs(x: number, y: number): void {
    if (document.activeElement === jumpXEl || document.activeElement === jumpYEl) {
      return;
    }
    jumpXEl.value = String(Math.round(x));
    jumpYEl.value = String(Math.round(y));
    clearJumpError();
  }

  function setConnectionState(state: ConnectionState): void {
    sseStatusEl.dataset.state = state;
    sseLabelEl.textContent = CONNECTION_LABELS[state];
  }

  function setCooldown(message: string, isError = false): void {
    cooldownEl.textContent = message;
    cooldownEl.classList.toggle('cooldown--error', isError);
  }

  function setNotice(message: string): void {
    noticeEl.textContent = message;
  }

  return {
    setCoords,
    setZoom,
    setJumpInputs,
    setConnectionState,
    setCooldown,
    setNotice,
  };
}
