# Infinite Canvas — Project Agent Rules

## Architecture Source of Truth

- Follow all decisions in `.decisions/01-stack-and-canvas.md` through `.decisions/06-ops-and-observability.md`.
- Do not introduce UI frameworks or extra unit-test frameworks (use `node:test` for unit/integration and `@playwright/test` for browser E2E).
- Ask before changing any core decision (chunk layout, Redis persistence, SSE protocol, cookie identity, or `minZoom`).

## Stack & Layout

- Node.js (`>=26.15.0`) ESM TypeScript repository managed with `npm` workspaces (`packages/shared`, `packages/server`, `packages/web`).
- Shared constants, coordinate/bitfield math, SSE wire helpers, and `zod` schemas in `packages/shared` (`@infinite-canvas/shared`), built to `dist/` with `tsc`.
- Backend source in `packages/server/src/`, built with `tsc`; vanilla HTML5 `<canvas>` TypeScript frontend in `packages/web/src/`, built with `vite` to `packages/web/dist/` (proxied to Express in dev via `npm run dev:web` + `npm run dev:server`, served via Express/Caddy in prod).
- Pure unit tests (no mocks) in `packages/{shared,server,web}/tests/`; real Redis backend integration tests in `tests/integration/`; Playwright browser E2E tests in `tests/e2e/`; load simulator in `scripts/`.
- Use `express`, `node:crypto`, and `node:test`; keep dependencies minimal (`express`, `ioredis`, `zod`, `pino`, and OpenTelemetry SDK for runtime; `vite` for frontend build/dev; `@playwright/test` for browser E2E) and pinned to exact versions.

## Runtime & Security Guardrails

- Enforce strict JSON body size caps (1 KB max) on `QUERY /api/chunks`, `POST /api/pixels`, and `PUT /api/stream/:clientId/viewport`.
- Validate coordinates (`int32`), palette color index (`0..15`), and viewport bounds (max-chunks cap derived from 150,000 visible pixels).
- Bind `clientId` on `PUT /api/stream/:clientId/viewport` to the authenticated `player_id` cookie.
- Require `COOKIE_SECRET` when `NODE_ENV=production` (fail fast on startup); use a dev fallback locally.
- Send periodic SSE keepalive comments (`: keepalive\n\n`) and close all SSE streams with randomized `retry` jitter (`500–2500 ms`) on `SIGTERM`/`SIGINT`.
- Never use wall-clock timestamps (`Date.now()`) for cooldown enforcement; rely solely on Redis `SET NX PX` and `PTTL`.
- Emit structured JSON logs to stdout with OpenTelemetry `trace_id` and `span_id` when a span is active.

## Quality Gates

Run and pass before completing code changes:

1. `npm run lint` (`oxlint --type-aware --deny-warnings`)
2. `npm run format:check` (`oxfmt --check`)
3. `npm run typecheck` (`tsc -p tsconfig.typecheck.json --noEmit`)
4. `npm test` (`test:unit` + `test:integration`) and `npm run test:e2e` (for browser changes)

## Commits

- Follow Conventional Commits (`feat`, `fix`, `chore`, `docs`, `refactor`, `test`, `ci`, `perf`, `build`, `style`, `revert`).
- Lefthook enforces `pre-commit` (`oxlint`, `oxfmt --check`, `typecheck`) and `commit-msg` validation.
