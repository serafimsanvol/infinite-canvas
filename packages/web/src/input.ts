import type { CanvasRenderer, WorldPoint } from './renderer.ts';

const DRAG_THRESHOLD_PX = 4;
const WHEEL_ZOOM_SENSITIVITY = 0.0018;
const MAX_WHEEL_DELTA = 250;

export interface CanvasInputCallbacks {
  onHover(pixel: WorldPoint): void;
  onCameraMoved(): void;
  onClickPixel(pixel: WorldPoint): void;
}

function normalizeWheelDelta(event: WheelEvent): number {
  let delta = event.deltaY;
  if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) {
    delta *= 16;
  } else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
    delta *= window.innerHeight;
  }
  return Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, delta));
}

export function bindCanvasInput(
  canvas: HTMLCanvasElement,
  renderer: CanvasRenderer,
  callbacks: CanvasInputCallbacks,
): void {
  let drag: {
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
  } | null = null;

  function updateHover(clientX: number, clientY: number): void {
    const next = renderer.screenToWorld(clientX, clientY);
    if (renderer.setHoveredPixel(next) && next) {
      callbacks.onHover(next);
    }
  }

  function endDrag(event: PointerEvent, allowPaint: boolean): void {
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    const wasDragged = drag.moved;
    drag = null;
    canvas.classList.remove('is-dragging');
    if (canvas.hasPointerCapture(event.pointerId)) {
      canvas.releasePointerCapture(event.pointerId);
    }

    if (allowPaint && !wasDragged) {
      const target = renderer.screenToWorld(event.clientX, event.clientY);
      if (target) {
        renderer.setHoveredPixel(target);
        callbacks.onHover(target);
        callbacks.onClickPixel(target);
      }
      return;
    }

    if (allowPaint) {
      updateHover(event.clientX, event.clientY);
    }
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || drag !== null) {
      return;
    }
    drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false,
    };
    canvas.setPointerCapture(event.pointerId);
  });

  canvas.addEventListener('pointermove', (event) => {
    if (drag && drag.pointerId === event.pointerId) {
      if (
        !drag.moved &&
        Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > DRAG_THRESHOLD_PX
      ) {
        drag.moved = true;
        canvas.classList.add('is-dragging');
        renderer.setHoveredPixel(null);
      }

      if (drag.moved) {
        const dx = event.clientX - drag.lastX;
        const dy = event.clientY - drag.lastY;
        drag.lastX = event.clientX;
        drag.lastY = event.clientY;
        if (renderer.panBy(dx, dy)) {
          callbacks.onCameraMoved();
        }
        return;
      }
    }

    updateHover(event.clientX, event.clientY);
  });

  canvas.addEventListener('pointerup', (event) => endDrag(event, true));
  canvas.addEventListener('pointercancel', (event) => endDrag(event, false));
  canvas.addEventListener('pointerleave', () => {
    if (!drag?.moved) {
      renderer.setHoveredPixel(null);
    }
  });

  canvas.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault();
      const factor = Math.exp(-normalizeWheelDelta(event) * WHEEL_ZOOM_SENSITIVITY);
      if (renderer.zoomAt(event.clientX, event.clientY, factor)) {
        updateHover(event.clientX, event.clientY);
        callbacks.onCameraMoved();
      }
    },
    { passive: false },
  );
}
