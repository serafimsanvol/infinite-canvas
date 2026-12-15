# 01. Tech Stack & Canvas Constraints

## Tech Stack

**Decision:** Use TypeScript across an `npm` workspaces monorepo (`packages/shared`, `packages/server`, `packages/web`) with Express 5 and built-in `node:test` for the backend, vanilla HTML5 `<canvas>` + TypeScript + Vite (zero UI framework) for the browser client, and shared constants, coordinate/bitfield math, and `zod` wire schemas in `packages/shared`.

**Rationale:**

- Single typed language and shared `zod` contracts across backend, frontend, tests, and load-simulation scripts eliminate duplicated math/constants and catch wire mismatches early.
- Express 5 handles routing, JSON body size limits (`express.json`), static file serving (`express.static`), and async error propagation cleanly while still exposing raw `node:http` `ServerResponse` for SSE streaming and `http.Server` for graceful shutdown draining.
- `@opentelemetry/instrumentation-http` instruments Express's underlying `node:http` server natively.
- Vanilla HTML5 `<canvas>` with Vite avoids UI framework overhead while providing TypeScript compilation, workspace imports, and HMR during local development.

**Trade-offs:**

- Adds Express (runtime) and Vite (dev/build) plus `zod` in the browser bundle in exchange for shared runtime validation and maintainable TypeScript frontend modules.
- Larger container image and higher per-connection memory overhead than Go.
- Single-threaded execution can bottleneck under heavy CPU work; mitigated by keeping hot paths lightweight and binary.

## Pixel Color Storage

**Decision:** Store a palette index for each pixel instead of full color values.

**Rationale:** Minimize memory usage and network payload size.

**Scope:**

- The initial version supports 16 colors.
- The number of colors can increase in future iterations.

**Reference:**

- [everyonedraw.com](https://everyonedraw.com/) uses 16 colors.

## Minimum Zoom & Visible Pixel Limit

**Decision:** Set `minZoom = 4` (1 canvas pixel = 4×4 CSS pixels) with a hard cap of 150,000 visible canvas pixels.

**Rationale:** Keep memory usage (~65 KB at 4 bits/pixel), network traffic, and rendering load low in v1 without LOD/mipmaps.

**Scope:**

- Enforce the cap on any screen size with `minZoom = max(4, sqrt((viewportWidth * viewportHeight) / 150_000))`.
- On a Full HD screen (`1920 × 1080`), this shows `480 × 270` (~130,000) canvas pixels.
- The limit can increase in future iterations (e.g., `minZoom = 2` or `1`).

**Reference:**

- [everyonedraw.com](https://everyonedraw.com/) sets `minZoom = 1` (1:1 CSS pixels, ~2.07M pixels on Full HD).
