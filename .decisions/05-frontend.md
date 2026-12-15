# 05. Frontend Architecture

**Decision:** Build a zero-UI-framework vanilla HTML5 `<canvas>` TypeScript client in `packages/web` bundled with Vite, consuming `@infinite-canvas/shared` (constants, coordinate/bitfield math, and `zod` wire schemas), using per-chunk `OffscreenCanvas` caches, a 1,024-chunk LRU cache (~74 MB max), on-demand `requestAnimationFrame` rendering, debounced viewport sync (150 ms), and optimistic pixel placement with version-guarded rollback.

## Key Mechanics

- **Rendering:** Each loaded chunk caches `{ ver, bytes: Uint8Array(8192), canvas: OffscreenCanvas(128, 128) }` (~72 KB total: 8 KB bitfield + 64 KB RGBA bitmap). Pixel updates redraw only the single `1×1` cell in the chunk's `OffscreenCanvas` and set `needsRedraw = true` (0% idle CPU). The main canvas draws visible chunks with `imageSmoothingEnabled = false`.
- **LRU eviction:** A JS `Map` tracks insertion order (oldest first, freshest last). On access/update, re-inserting moves the chunk to the end (`O(1)`). When `cache.size > 1024`, iterate from the oldest entry, skip chunks inside the active viewport, explicitly release GPU backing stores (`canvas.width = canvas.height = 0`), and delete from the map.
- **Optimistic placement & safe rollback:** Clicking paints the pixel immediately (0 ms perceived latency) while recording `(prevColor, baseVer)`. On `429` or network error, revert to `prevColor` only if no newer SSE update overwrote that pixel in the meantime, and display the server's `retryAfterMs` countdown.
- **Navigation & UX:** Drag (>4 px threshold) pans, wheel zooms around cursor (`minZoom = max(4, sqrt(area / 150_000))`, `maxZoom = 40`), with 16-color palette, cursor `(x, y)` display, "Jump to `(x, y)`" input synced with URL `#x,y,z`, cooldown timer, and SSE status indicator.

## Trade-offs

- Optimistic updates require ~20 extra lines of pending-pixel tracking and version-guarded rollback compared to pessimistic rendering, in exchange for instant visual responsiveness over remote VPS latency.
- Keeping 1,024 chunks in memory (~74 MB) trades browser RAM for smooth back-and-forth panning without refetching recently visited regions.
