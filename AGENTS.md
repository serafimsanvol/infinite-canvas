# Infinite Canvas — Project Agent Rules

## Architecture Source of Truth

- Follow all decisions in `.decisions/01-stack-and-canvas.md` through `.decisions/06-ops-and-observability.md`.
- Do not introduce test frameworks, UI frameworks, or frontend bundlers.
- Ask before changing any core decision (chunk layout, Redis persistence, SSE protocol, cookie identity, or `minZoom`).

## Stack & Layout

- Single-package Node.js (`>=26.15.0`) ESM TypeScript repository managed with `npm`.
- Backend source in `src/`, built with `tsc` (`tsconfig.json`); tests in `tests/`; load simulator in `scripts/`.
- Vanilla HTML5 `<canvas>` + ES modules in `public/` (served by Caddy in Docker/prod, with Node.js fallback for local `npm run dev`).
- Use `express`, `node:crypto`, and `node:test`; keep dependencies minimal (`express`, `ioredis`, `zod`, `pino`, and OpenTelemetry SDK only for runtime) and pinned to exact versions.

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
4. `npm test` (once tests exist)

## Commits

- Follow Conventional Commits (`feat`, `fix`, `chore`, `docs`, `refactor`, `test`, `ci`, `perf`, `build`, `style`, `revert`).
- Lefthook enforces `pre-commit` (`oxlint`, `oxfmt --check`, `typecheck`) and `commit-msg` validation.
