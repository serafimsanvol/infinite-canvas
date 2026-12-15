import { PALETTE } from '@infinite-canvas/shared';

export interface ToolbarOptions {
  paletteEl: HTMLElement;
  coordsEl: HTMLElement;
  statusEl: HTMLElement;
  initialColor: number;
  onSelectColor: (color: number) => void;
}

export interface Toolbar {
  setCoords(x: number, y: number): void;
  setStatus(message: string, isError?: boolean): void;
}

export function initToolbar({
  paletteEl,
  coordsEl,
  statusEl,
  initialColor,
  onSelectColor,
}: ToolbarOptions): Toolbar {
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

  function setCoords(x: number, y: number): void {
    coordsEl.textContent = `(${x}, ${y})`;
  }

  function setStatus(message: string, isError = false): void {
    statusEl.textContent = message;
    statusEl.classList.toggle('status--error', isError);
  }

  return { setCoords, setStatus };
}
