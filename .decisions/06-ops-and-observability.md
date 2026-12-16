# 06. Observability, Ops, CI/CD & DX

## OpenTelemetry & Pipeline

**Decision:** Instrument the Node.js service with OpenTelemetry (OTLP HTTP export via `OTEL_EXPORTER_OTLP_ENDPOINT` and optional `OTEL_EXPORTER_OTLP_HEADERS` / `OTEL_RESOURCE_ATTRIBUTES`). Run `grafana/otel-lgtm` as a local-only observability overlay (`docker-compose.local.yml`, Grafana at `http://localhost:3001`) for zero-key development, and export production telemetry directly to **Grafana Cloud Free Tier** (native OTLP HTTP) with zero monitoring containers on the VPS.

**Prioritized Signals:**

- **Traces:** End-to-end spans for `POST /api/pixels` (HTTP → cooldown check → chunk Lua write → Redis publish) and `QUERY /api/chunks` (HTTP → Redis `MGET`).
- **Metrics:** `canvas_pixels_placed_total` (counter), `canvas_cooldown_rejections_total` (counter), `canvas_active_sse_clients` (up-down counter), `canvas_broadcast_latency_ms` (histogram: placement to SSE flush), and `canvas_viewport_chunks_fetched` (histogram).

**Trade-offs:**

- Local `otel-lgtm` via `docker-compose.local.yml` keeps zero-key offline DX (`make run`) and prevents `make simulate-stress` from consuming SaaS quotas, while keeping `docker-compose.yml` and `ops/Caddyfile` free of monitoring services.
- Offloading production telemetry to Grafana Cloud Free Tier (50 GB/mo traces, 10k active metric series, 14-day retention) avoids self-hosting monitoring on the VPS, reuses `ops/grafana/infinite-canvas.json`, and stays 100% vendor-agnostic via standard OTLP env vars. (Datadog's free tier is infrastructure-only and excludes APM/traces and custom OTLP metrics.)
- When `OTEL_EXPORTER_OTLP_ENDPOINT` is unset in production, `initTelemetry` cleanly no-ops while structured JSON logs remain available on stdout (`docker compose logs app`).

## Health, Readiness & Graceful Shutdown

**Decision:** Expose `/healthz` (process liveness only) and `/readyz` (`!isShuttingDown` + Redis `PING` <500 ms), and handle `SIGTERM`/`SIGINT` by flipping `/readyz` to `503`, immediately closing SSE streams with randomized `retry` jitter (`500–2500 ms`), draining in-flight HTTP requests, closing Redis, and flushing OpenTelemetry before exit (10 s hard timeout).

**Rationale:**

- Separating `/healthz` from Redis avoids cascading container restart loops during brief Redis hiccups, while `/readyz` stops load balancers from routing traffic to unhealthy or draining instances.
- Node.js `server.close()` hangs indefinitely on open SSE streams until `SIGKILL`; explicitly ending SSE streams ensures clean exit in <1–2 s with guaranteed telemetry flush.
- Randomized `retry` jitter prevents reconnect thundering herds; clients recover gap-free via per-chunk version (`cver`) checks.

**Trade-offs:**

- Clients experience a brief 0.5–2.5 s live-stream pause during deploys instead of holding streams open for several seconds during drain.

## Reverse Proxy, CI/CD & Deployment

**Decision:** Place Caddy in front of Node.js for automatic HTTPS, HTTP/2 multiplexing, and unbuffered SSE streaming (`flush_interval -1`); run lint, tests (with a Redis service container), and container image builds/pushes to GHCR in GitHub Actions; deploy the 3-container production Docker Compose stack (`Caddy + Node.js + Redis`) live on a single Hetzner Linux VPS (`2 vCPU, 2 GB RAM + 2 GB swapfile, 40 GB SSD`).

**Rationale:**

- Caddy handles HTTP/2 and Let's Encrypt TLS termination cleanly in minimal configuration while keeping Node.js a plain HTTP server.
- Keeping monitoring off the VPS eliminates ~1 GB of container RAM overhead and dead proxy routes, fitting the full production stack (`redis <= 768 MB`, `app <= 512 MB`, `caddy <= 256 MB`) on a 2 GB host while `docker-compose.local.yml` adds `otel-lgtm` locally.
- GitHub Actions with a Redis service container verifies real cooldown concurrency/race tests in CI before publishing immutable images to GHCR; `deploy.yml` syncs `docker-compose.yml` and `ops/` (excluding `ops/grafana/`).

**Trade-offs & Guardrails:**

- Running on a 2 GB RAM host leaves tighter headroom during Redis `BGSAVE` spikes or deploys; mitigated with container memory caps (`redis` 768 MB / `maxmemory 512mb` `noeviction`, `app` 512 MB, `caddy` 256 MB) and a 2 GB swapfile (`vm.swappiness=10`).
- External SaaS telemetry (Grafana Cloud Free Tier) is configured via VPS `.env` (`OTEL_EXPORTER_OTLP_ENDPOINT` + `OTEL_EXPORTER_OTLP_HEADERS`) rather than self-hosted on the VPS.

## Developer Experience, Testing & Load Simulation

**Decision:** Provide `Makefile` targets (`make run`, `make test`, `make test-unit`, `make test-integration`, `make test-e2e`, `make lint`, `make simulate`, `make simulate-stress`), three-tier tests (mock-free pure `node:test` unit tests + real Express/Redis `node:test` integration tests covering all routes, Lua writes, cooldown rollback, SSE Pub/Sub, and 20-way parallel cooldown concurrency + `@playwright/test` browser E2E tests for core user journeys), and a dual-mode bot simulator (`MODE=mixed` default: 70% normal painting + 30% cooldown spammers + SSE viewers; `MODE=stress`: unthrottled RPS load).

**Trade-offs:**

- Running unit → integration → E2E as separate tiers gives fast feedback locally and fail-fast ordering in CI without mocking Redis or Express internals.
- `@playwright/test` adds Chromium binary weight and CI runtime (~30–60 s) in exchange for real browser `<canvas>` rendering, pointer/hash navigation, and live two-tab SSE verification with built-in failure traces.
- Supporting both `mixed` and `stress` modes adds ~15 lines to `scripts/simulate.ts` while letting reviewers verify both realistic dashboard behavior and peak load behavior out of the box.
