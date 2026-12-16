# 06. Observability, Ops, CI/CD & DX

## OpenTelemetry & Local Pipeline

**Decision:** Instrument the Node.js service with OpenTelemetry (OTLP export via `OTEL_EXPORTER_OTLP_ENDPOINT`) and run `grafana/otel-lgtm` as a single all-in-one observability container in `docker compose up` with pre-provisioned Grafana dashboards.

**Prioritized Signals:**

- **Traces:** End-to-end spans for `POST /api/pixels` (HTTP → cooldown check → chunk Lua write → Redis publish) and `QUERY /api/chunks` (HTTP → Redis `MGET`).
- **Metrics:** `canvas_pixels_placed_total` (counter), `canvas_cooldown_rejections_total` (counter), `canvas_active_sse_clients` (up-down counter), `canvas_broadcast_latency_ms` (histogram: placement to SSE flush), and `canvas_viewport_chunks_fetched` (histogram).

**Trade-offs:**

- Single container (`otel-lgtm`) delivers zero-key local DX (Tempo + Prometheus + Grafana out of the box) within the 7–8h timebox while staying 100% vendor-agnostic (pointing `OTEL_EXPORTER_OTLP_ENDPOINT` to Datadog OTLP intake requires zero code changes).
- Hides the internal OTel Collector config compared to separate Collector + Jaeger + Prometheus containers and uses ~400–600 MB RAM.

## Health, Readiness & Graceful Shutdown

**Decision:** Expose `/healthz` (process liveness only) and `/readyz` (`!isShuttingDown` + Redis `PING` <500 ms), and handle `SIGTERM`/`SIGINT` by flipping `/readyz` to `503`, immediately closing SSE streams with randomized `retry` jitter (`500–2500 ms`), draining in-flight HTTP requests, closing Redis, and flushing OpenTelemetry before exit (10 s hard timeout).

**Rationale:**

- Separating `/healthz` from Redis avoids cascading container restart loops during brief Redis hiccups, while `/readyz` stops load balancers from routing traffic to unhealthy or draining instances.
- Node.js `server.close()` hangs indefinitely on open SSE streams until `SIGKILL`; explicitly ending SSE streams ensures clean exit in <1–2 s with guaranteed telemetry flush.
- Randomized `retry` jitter prevents reconnect thundering herds; clients recover gap-free via per-chunk version (`cver`) checks.

**Trade-offs:**

- Clients experience a brief 0.5–2.5 s live-stream pause during deploys instead of holding streams open for several seconds during drain.

## Reverse Proxy, CI/CD & Deployment

**Decision:** Place Caddy in front of Node.js for automatic HTTPS, HTTP/2 multiplexing, and unbuffered SSE streaming (`flush_interval -1`); run lint, tests (with a Redis service container), and container image builds/pushes to GHCR in GitHub Actions; deploy the full Docker Compose stack (`Caddy + Node.js + Redis + grafana/otel-lgtm`) live on a single Hetzner Linux VPS (`2 vCPU, 4 GB RAM, 40 GB SSD`).

**Rationale:**

- Caddy handles HTTP/2 and Let's Encrypt TLS termination cleanly in minimal configuration while keeping Node.js a plain HTTP server.
- Running the same Docker Compose topology locally and on the single VPS preserves local/prod parity and lets reviewers test both the live canvas and observability stack.
- GitHub Actions with a Redis service container verifies real cooldown concurrency/race tests in CI before publishing immutable images to GHCR.

**Trade-offs & Guardrails:**

- Co-locating `grafana/otel-lgtm` with Node.js and Redis on a 4 GB RAM host reduces headroom under high load; mitigated with Docker memory limits (`otel-lgtm <= 1 GB`, Redis `maxmemory 512mb` with `noeviction`) and short local telemetry retention (24h).
- Adds ~1–1.5 h of VPS/DNS/ops work within the timebox compared to documentation-only deployment configs.

## Developer Experience, Testing & Load Simulation

**Decision:** Provide `Makefile` targets (`make run`, `make test`, `make test-unit`, `make test-integration`, `make test-e2e`, `make lint`, `make simulate`, `make simulate-stress`), three-tier tests (mock-free pure `node:test` unit tests + real Express/Redis `node:test` integration tests covering all routes, Lua writes, cooldown rollback, SSE Pub/Sub, and 20-way parallel cooldown concurrency + `@playwright/test` browser E2E tests for core user journeys), and a dual-mode bot simulator (`MODE=mixed` default: 70% normal painting + 30% cooldown spammers + SSE viewers; `MODE=stress`: unthrottled RPS load).

**Trade-offs:**

- Running unit → integration → E2E as separate tiers gives fast feedback locally and fail-fast ordering in CI without mocking Redis or Express internals.
- `@playwright/test` adds Chromium binary weight and CI runtime (~30–60 s) in exchange for real browser `<canvas>` rendering, pointer/hash navigation, and live two-tab SSE verification with built-in failure traces.
- Supporting both `mixed` and `stress` modes adds ~15 lines to `scripts/simulate.ts` while letting reviewers verify both realistic dashboard behavior and peak load behavior out of the box.
