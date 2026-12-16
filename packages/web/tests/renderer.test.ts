import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CHUNK_COORD_MAX,
  CHUNK_COORD_MIN,
  INT32_MAX,
  INT32_MIN,
  MAX_CHUNKS_PER_REQUEST,
  MAX_ZOOM,
  MIN_ZOOM,
} from '@infinite-canvas/shared';
import { computeMinZoom, computeVisibleBounds, zoomCameraAt } from '../src/renderer.ts';
import { formatCameraHash, parseCameraHash, parseInt32Input } from '../src/ui.ts';

describe('camera and viewport math', () => {
  it('computes minZoom respecting MIN_ZOOM, 150k visible pixels, and 36-chunk cap', () => {
    assert.equal(computeMinZoom(1920, 1080), MIN_ZOOM);

    const zoom4k = computeMinZoom(3840, 2160);
    assert.ok(zoom4k > 7.4 && zoom4k < 7.5);

    const extremeZoom = computeMinZoom(12000, 100);
    const bounds = computeVisibleBounds({ x: 0, y: 0, zoom: extremeZoom }, 12000, 100);
    const count = (bounds.maxCx - bounds.minCx + 1) * (bounds.maxCy - bounds.minCy + 1);
    assert.ok(count <= MAX_CHUNKS_PER_REQUEST);
  });

  it('computes visible bounds for negative coordinates and clamps at int32 boundaries', () => {
    const bounds = computeVisibleBounds({ x: -10, y: -10, zoom: 10 }, 400, 400);
    assert.deepEqual(bounds, { minCx: -1, maxCx: 0, minCy: -1, maxCy: 0 });

    const minEdge = computeVisibleBounds({ x: INT32_MIN, y: INT32_MIN, zoom: 10 }, 400, 400);
    assert.equal(minEdge.minCx, CHUNK_COORD_MIN);
    assert.equal(minEdge.minCy, CHUNK_COORD_MIN);

    const maxEdge = computeVisibleBounds({ x: INT32_MAX, y: INT32_MAX, zoom: 10 }, 400, 400);
    assert.equal(maxEdge.maxCx, CHUNK_COORD_MAX);
    assert.equal(maxEdge.maxCy, CHUNK_COORD_MAX);
  });

  it('keeps the cursor world anchor fixed during wheel zoom', () => {
    const viewportW = 1000;
    const viewportH = 800;
    const localX = 720;
    const localY = 260;
    const initial = { x: 40, y: -25, zoom: 10 };

    const anchorBeforeX = (localX - viewportW / 2) / initial.zoom + initial.x;
    const anchorBeforeY = (localY - viewportH / 2) / initial.zoom + initial.y;

    const zoomed = zoomCameraAt(initial, localX, localY, 1.5, viewportW, viewportH);
    const anchorAfterX = (localX - viewportW / 2) / zoomed.zoom + zoomed.x;
    const anchorAfterY = (localY - viewportH / 2) / zoomed.zoom + zoomed.y;

    assert.equal(zoomed.zoom, 15);
    assert.ok(Math.abs(anchorAfterX - anchorBeforeX) < 1e-9);
    assert.ok(Math.abs(anchorAfterY - anchorBeforeY) < 1e-9);

    const clamped = zoomCameraAt(initial, localX, localY, 100, viewportW, viewportH);
    assert.equal(clamped.zoom, MAX_ZOOM);
  });

  it('parses and formats #x,y,z camera hashes and validates int32 jump inputs', () => {
    assert.deepEqual(parseCameraHash('#-120,340,12.5', 4), { x: -120, y: 340, zoom: 12.5 });
    assert.deepEqual(parseCameraHash('#5,-7', 4), { x: 5, y: -7, zoom: 10 });
    assert.deepEqual(parseCameraHash('#0,0,1', 6), { x: 0, y: 0, zoom: 6 });
    assert.equal(parseCameraHash('#abc,10,10', 4), null);
    assert.equal(parseCameraHash(`#${INT32_MAX + 1},0,10`, 4), null);
    assert.equal(formatCameraHash({ x: -12.4, y: 8.6, zoom: 10 }), '#-12,9,10');
    assert.equal(formatCameraHash({ x: 0, y: 0, zoom: 7.44 }), '#0,0,7.4');

    assert.equal(parseInt32Input('0'), 0);
    assert.equal(parseInt32Input(String(INT32_MIN)), INT32_MIN);
    assert.equal(parseInt32Input(String(INT32_MAX)), INT32_MAX);
    assert.equal(parseInt32Input('12.5'), null);
    assert.equal(parseInt32Input(String(INT32_MAX + 1)), null);
    assert.equal(parseInt32Input(''), null);
  });
});
