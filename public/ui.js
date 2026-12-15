import { PALETTE } from './constants.js';

export function initToolbar({ paletteEl, coordsEl, statusEl, initialColor, onSelectColor }) {
  const buttons = [];

  for (let i = 0; i < PALETTE.length; i++) {
    const hex = PALETTE[i];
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
        buttons[j].setAttribute('aria-checked', String(j === i));
      }
    });
    buttons.push(button);
    paletteEl.append(button);
  }

  function setCoords(x, y) {
    coordsEl.textContent = `(${x}, ${y})`;
  }

  function setStatus(message, isError = false) {
    statusEl.textContent = message;
    statusEl.classList.toggle('status--error', isError);
  }

  return { setCoords, setStatus };
}
