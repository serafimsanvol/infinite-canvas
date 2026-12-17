# Architecture Decision Log

Engineering decisions, trade-offs, and scaling path for **Collaborative Infinite Canvas** (live at https://canvas.compress.cat/). For system topology and sync sequence diagrams, see [README.md](README.md).

## 1. Canvas Representation

### Grid Partitioning & Storage Layout

**Decision:** Partition the infinite `int32` grid (`[-2^31, 2^31 - 1]`) into `128×128` chunks stored in Redis as hash-tagged keys `chunk:{cx:cy}` (4 bits per pixel via `BITFIELD ... SET u4`, 8 KB per chunk) paired with monotonic version keys `cver:{cx:cy}`. Store palette indices (`0..15`, classic 16-color r/place palette; index `0` = untouched white background) instead of RGB values.

**Why:**

- **Sparse by default:** Untouched regions consume 0 bytes in Redis; missing keys render as background color `0`.
- **Dense memory packing:** 4 bits/pixel halves RAM and payload size compared to 8-bit buffers. 1 GB of Redis RAM holds ~125,000 active chunks (~2 billion pixels).
- **Single-round-trip reads:** `cx = floor(x / 128)` maps any coordinate in `O(1)`. Viewport loads batch cleanly into two Redis `MGET` calls (versions, then only changed chunk buffers).
- **Cluster-ready keys:** Hash tags `{cx:cy}` pin `chunk:{cx:cy}` and `cver:{cx:cy}` to the same Redis Cluster hash slot so the atomic write Lua script stays single-slot.
- **No JS precision loss:** Signed `int32` coordinates span ~4.29B × 4.29B pixels safely inside JS integer math.

**Query & Storage Alternatives Considered:**

| Option                                        | Read Viewport (`1920×1080`, `minZoom=4`) | Write Single Pixel    | Memory / Complexity Trade-off                                     |
| --------------------------------------------- | ---------------------------------------- | --------------------- | ----------------------------------------------------------------- |
| **`128×128` 4-bit Redis `BITFIELD` (chosen)** | 12–20 keys (`2 × MGET`, ~1–2 ms)         | `O(1)` in-place Lua   | 8 KB/chunk; expanding past 16 colors requires `u4 → u8` migration |
| Per-pixel keys / Redis Hash (`HSET x:y c`)    | Scan or 130k+ lookups; slow range query  | `O(1)`                | High per-key overhead (~60–100 B/pixel vs 0.5 B/pixel)            |
| PostgreSQL / PostGIS `(x, y, color)`          | Spatial index range query                | Row upsert + WAL sync | Durable, but heavier write latency and extra cache-sync layer     |
| Smaller chunks (`32×32`)                      | 150–250 keys/viewport                    | `O(1)`                | Lower write amplification on cold fetch, higher key/metadata cost |

### Persistence Strategy

**Decision:** Use Redis as the single source of truth with hybrid persistence (`appendonly yes`, `appendfsync everysec`, `aof-use-rdb-preamble yes`, periodic RDB snapshots in [ops/redis.conf](ops/redis.conf)) and `maxmemory 512mb` with `maxmemory-policy noeviction`.

**Trade-offs:**

- Eliminates cache-to-DB dual-write bugs and write-behind workers within the assignment scope while keeping Node.js stateless.
- Accepts up to 1 second of data loss on abrupt host power failure (`everysec`).
- `noeviction` fails writes explicitly rather than silently dropping canvas art when RAM fills.
- All active chunks must fit in RAM; cold-chunk archival to object storage is deferred to the scaling path.
- Off-peak `BGSAVE` + copying `dump.rdb` to object storage covers off-host backups while limiting Copy-on-Write (`fork()`) memory spikes.

### Zoom & Visible Pixel Guardrails

**Decision:** Enforce `minZoom = max(4, sqrt((viewportWidth * viewportHeight) / 150_000))` (`maxZoom = 40`), capping visible canvas pixels at `150,000` (`480 × 270` on Full HD) and capping server viewport queries/subscriptions at `MAX_CHUNKS_PER_REQUEST = 36` chunks and `1 KB` JSON bodies.

**Trade-offs:**

- Keeps worst-case viewport fetches bounded (~288 KB raw / ~384 KB base64 before gzip) and avoids needing LOD/mipmap pyramids in v1.
- Cannot zoom out to 1:1 CSS pixels or a full-world minimap until multi-resolution overview tiles are added.

---

## 2. Player Identity & Cooldowns

### Zero-Friction Identity

**Decision:** Issue an automatic, server-signed cookie (`player_id=<uuidv4>.<base64url(HMAC-SHA256)>`) on first `/api/stream` or `/api/pixels` interaction with `HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000` (plus `Secure` when `NODE_ENV=production`). Signatures are verified with `crypto.timingSafeEqual`. `COOKIE_SECRET` is mandatory in production (fail-fast startup).

**Why:**

- Zero signup friction for players and reviewers while preventing `player_id` spoofing.
- Supports multiple distinct players behind the same Wi-Fi/NAT and multi-bot simulation (`make simulate`), unlike IP-based rate limiting.
- Keeps the cooldown key strictly bound to `player_id`, so OAuth/OIDC can replace cookie issuance later without changing cooldown storage.

**Trade-offs:**

- Clearing cookies or opening an incognito window mints a new `player_id` and resets cooldown. Accepted for v1; real multi-account deterrence requires authenticated accounts plus edge WAF/bot protection.
- `PUT /api/stream/:clientId/viewport` checks that the authenticated `player_id` cookie owns `clientId`, preventing one client from mutating another player's SSE subscription.

### Atomic Cooldown Enforcement & Edge Cases

**Decision:** Enforce cooldowns in two Redis operations ([cooldown.ts](packages/server/src/redis/cooldown.ts), [chunks.ts](packages/server/src/redis/chunks.ts)):

1. **Claim slot:** `SET cooldown:{playerId} 1 PX {cooldownMs} NX`.
2. **Write & broadcast:** Atomic Lua script on `{chunk:{cx:cy}, cver:{cx:cy}}` performing `BITFIELD SET u4`, `INCR cver`, and `PUBLISH pixels:updates`.

**Edge Cases Handled:**

- **Same-player concurrency / race conditions:** `SET ... NX` guarantees that out of `N` parallel requests from one player, exactly one acquires the slot. Losers query `PTTL cooldown:{playerId}` and receive `HTTP 429 Too Many Requests` with `Retry-After` (rounded-up seconds) and JSON `{ error, retryAfterMs }`. If the key expires between `SET NX` and `PTTL` (`pttl <= 0`), the handler retries `SET NX` once before rejecting.
- **Cross-player concurrency on the same pixel:** No pixel-level lock; Redis serializes the Lua script so last-write-wins cleanly with monotonic `cver`.
- **Clock skew:** Never uses app-server or browser wall clocks (`Date.now()`) for cooldown enforcement. Redis tracks relative `PX`/`PTTL` on its internal monotonic clock, and clients render countdowns from relative `retryAfterMs`.
- **Partial failure rollback:** If step 2 throws after step 1 succeeds, a best-effort `DEL cooldown:{playerId}` releases the player's cooldown so transient write errors do not penalize them.

**Trade-off:** Two Redis round-trips add ~1 ms compared to a single multi-key Lua script, which is negligible next to multi-second cooldowns and keeps `cooldown:{playerId}` decoupled from `chunk:{cx:cy}` so keys shard cleanly in Redis Cluster.

---

## 3. Real-Time Protocol & Sync

### Transport Selection: SSE over HTTP/2

**Decision:** Use Server-Sent Events (`GET /api/stream`) over HTTP/2 for server-to-client pixel pushes, paired with standard HTTP endpoints (`QUERY /api/chunks`, `POST /api/pixels`, `PUT /api/stream/:clientId/viewport`).

| Factor                        | **SSE over HTTP/2 (chosen)**                       | WebSockets                                    | Short / Long Polling                    |
| ----------------------------- | -------------------------------------------------- | --------------------------------------------- | --------------------------------------- |
| **Connection overhead**       | Shares 1 TCP+TLS connection with REST (~45–55 KB)  | Separate upgrade connection (~70–90 KB total) | Repeated HTTP handshakes or idle holds  |
| **HTTP semantics & OTel**     | Native `429` + `Retry-After` on `POST /api/pixels` | Custom error framing; manual span propagation | Native HTTP, high latency/request churn |
| **Reconnect & proxy support** | Built-in `EventSource` + server `retry:` jitter    | Custom reconnect/backoff logic + `ws` dep     | Stateless, poor real-time latency       |
| **Wire efficiency**           | Compact CSV (`x,y,c,cx,cy,ver`, ~22 B + framing)   | Binary frames (~11 B/pixel), bidirectional    | Highest overhead                        |
| **Viewport updates**          | Separate `PUT /api/stream/:clientId/viewport`      | In-band over existing socket                  | Sent on each poll                       |

**Trade-offs:**

- Text framing adds ~20–30% overhead unbatched (up to ~1.7–2× when batched) versus binary WebSockets, acceptable for single-pixel collaborative edits.
- Unidirectional push requires a lightweight `PUT /api/stream/:clientId/viewport` (debounced 150 ms) when panning/zooming, keeping the stream open without reconnect churn.
- Periodic `: keepalive\n\n` comments every `15 s` prevent idle proxy/NAT timeouts, and Caddy sets `flush_interval -1` on `/api/stream` so events flush immediately without proxy buffering.

### Gap-Free Initial Sync & Incremental Reconnects

**Decision:** Combine **subscribe-first buffering** with **per-chunk monotonic versions (`cver:{cx:cy}`)** ([network.ts](packages/web/src/network.ts)).

**Mechanism:**

1. Client opens `GET /api/stream?minCx=&maxCx=&minCy=&maxCy=` first, receives `event: init` (`{ clientId, cooldownMs }`), and buffers incoming pixel events while `syncing = true`.
2. Client sends `QUERY /api/chunks` with `{ minCx, maxCx, minCy, maxCy, known }`, where `known` maps cached `"cx:cy"` IDs to their last applied `ver`.
3. Server executes `MGET cver:{cx:cy}` and fetches `chunk:{cx:cy}` **only** for existing chunks where `serverVer > known[id]` (0 bytes returned for unchanged or empty chunks).
4. Client renders fetched chunks, flips `syncing = false`, and drains the buffer: events with `event.ver <= chunk.ver` are discarded as already included in the snapshot; events with `event.ver > chunk.ver` are applied in order.

**Why:** Eliminates both missed updates (race between snapshot read and stream subscribe) and stale overwrites without a global `INCR` sequence bottleneck. Adding `cver:{cx:cy}` costs ~50 bytes/chunk in Redis.

### Broadcast Filtering & HTTP Contract

**Decision:**

- **Viewport filtering & 100 ms micro-batching:** Each Node.js process holds one Redis Pub/Sub subscription (`pixels:updates`) and maintains an in-memory inverted index `Map<"cx:cy", Set<SseClient>>`, forwarding pixel frames only to clients whose viewport contains `(cx, cy)`. Incoming broadcasts are buffered per chunk and flushed every `SSE_BATCH_MS` (default `100 ms`, `0` disables) as one standard multi-line SSE frame (`data: p1\ndata: p2\n\n`; single-pixel batches remain `data: p1\n\n`), parsed by `parseSsePixelBatch`. Slow consumers exceeding `SSE_MAX_BUFFER_BYTES` (default `64 KB`) are evicted to prevent OOM and reconnect cleanly via `cver` delta sync; keepalives are distributed across 60 time slots to avoid 15 s event-loop spikes.
- **Sticky stream routing:** Caddy ([ops/Caddyfile](ops/Caddyfile)) discovers `app` replicas via dynamic DNS (`dynamic a`) and applies `lb_policy cookie lb_node` on `/api/stream*` so `PUT /api/stream/:clientId/viewport` routes to the exact Node.js instance holding that SSE stream, while stateless `POST /api/pixels` and `QUERY /api/chunks` load-balance across all replicas (`lb_policy least_conn`).
- **`QUERY /api/chunks` with JSON + base64:** Uses the HTTP `QUERY` method (safe/idempotent with a structured JSON body for `known` maps, avoiding URL length limits and query-string coercion) and JSON + base64 payloads (+33% pre-gzip over custom binary, compressing well under Caddy gzip with zero custom binary parser).
- **No `/api/config` endpoint:** Static constants (`PALETTE`, `CHUNK_SIZE`, `MIN_ZOOM`) are shared via `@infinite-canvas/shared`, while runtime `cooldownMs` and `clientId` arrive inside the SSE `init` event and `POST /api/pixels` response—saving one startup round-trip.

**Trade-off:** `QUERY` is a modern HTTP method (RFC draft / Node.js + Express 5 + Caddy supported), but restrictive corporate proxies or legacy WAFs may reject non-standard verbs. If encountered in enterprise environments, `POST /api/chunks/query` is a drop-in fallback.

---

## 4. Observability & Ops

### OpenTelemetry Instrumentation

**Decision:** Instrument the backend with `@opentelemetry/sdk-node` exporting standard OTLP HTTP (`/v1/traces`, `/v1/metrics`), configured purely via standard `OTEL_*` environment variables (including `OTEL_TRACES_SAMPLER` / `OTEL_TRACES_SAMPLER_ARG`) with `service.instance.id` set to container hostname for multi-replica metric aggregation ([otel.ts](packages/server/src/otel.ts)). Structured JSON logs (`pino`) inject active `trace_id` and `span_id` automatically ([logger.ts](packages/server/src/logger.ts)).

**Prioritized Signals:**

- **Traces:** Auto-instrumented HTTP spans (`HttpInstrumentation`, ignoring `/healthz` and `/readyz` to avoid probe noise) with normalized `http.route` names, plus custom spans for critical paths:
  - `POST /api/pixels` → `cooldown.claim`, `redis.pixel.write` (with `redis.publish` event), and `cooldown.release` on rollback.
  - `QUERY /api/chunks` → `redis.chunks.mget_versions` and `redis.chunks.mget_data`.
- **Metrics:**
  - **Canvas domain:**
    - `canvas_pixels_placed_total` (Counter) — write throughput.
    - `canvas_cooldown_rejections_total` (Counter) — rate-limit pressure / abuse visibility.
    - `canvas_active_sse_clients` (UpDownCounter) — live concurrency and memory pressure indicator.
    - `canvas_sse_slow_consumer_evictions_total` (Counter) — SSE streams disconnected due to socket backpressure (`writableLength > SSE_MAX_BUFFER_BYTES`).
    - `canvas_broadcast_latency_ms` (Histogram, ms) — end-to-end latency from pixel placement (`performance.timeOrigin + performance.now()` in microseconds carried through Redis Pub/Sub and stripped before SSE emit) to SSE socket flush.
    - `canvas_viewport_chunks_fetched` (Histogram) — read amplification and cache hit effectiveness (`known` version filtering).
  - **HTTP RED:**
    - `http.server.request.duration` (Histogram, s; via `HttpInstrumentation` with `http.route` attached via OTel RPC metadata) — per-route request rate, 4xx/5xx error rate, and p50/p95/p99 latency.
    - `http_server_active_requests` (UpDownCounter) — active in-flight HTTP requests (excluding health probes and long-lived SSE streams).
  - **Node.js runtime & process** (collected via stdlib `node:perf_hooks`, `node:v8`, and `process` in [runtime-metrics.ts](packages/server/src/runtime-metrics.ts) with zero extra dependencies):
    - `nodejs_eventloop_delay` (ObservableGauge, s; `stat=p50|p95|p99|max`) and `nodejs_eventloop_utilization_ratio` (ObservableGauge).
    - `process_memory_usage` (ObservableGauge, bytes; `type=rss|heap_used|heap_total|external|array_buffers|heap_limit`) and `process_cpu_time` (ObservableCounter, s; `mode=user|system`).
    - `nodejs_gc_duration` (Histogram, s; `kind=minor|major|incremental|weakcb`) and `nodejs_active_resources` (ObservableGauge).
  - **Redis client & server health** (app-emitted OTLP via [redis/metrics.ts](packages/server/src/redis/metrics.ts), zero sidecar exporters):
    - `redis_operation_duration` (Histogram, s) and `redis_operation_errors_total` (Counter) labeled by `operation` (`pixel.write`, `chunks.mget_versions`, `chunks.mget_data`, `cooldown.claim`, `cooldown.release`).
    - `redis_connection_ready` (`client=primary|pubsub`) plus periodic `INFO` gauges (`redis_memory_used`, `redis_memory_max`, `redis_connected_clients`, `redis_keys`) to monitor headroom against the `512mb` `noeviction` cap.

### Local vs. Production Telemetry Pipeline

**Decision:** Run `grafana/otel-lgtm` in a local-only Compose overlay ([docker-compose.local.yml](docker-compose.local.yml), Grafana at `http://localhost:3001` with pre-provisioned [ops/grafana/infinite-canvas.json](ops/grafana/infinite-canvas.json)) and export production OTLP HTTP directly to **Grafana Cloud Free Tier** with zero monitoring containers on the VPS.

**Trade-offs:**

- Local `otel-lgtm` gives zero-key offline DX (`make run`) and keeps `make simulate-stress` from burning SaaS quotas.
- Grafana Cloud Free Tier includes OTLP traces (50 GB/mo) and metrics (10k active series, 14-day retention) while reusing the exact same dashboard JSON; Datadog's free tier excludes APM traces and custom OTLP metrics.
- When `OTEL_EXPORTER_OTLP_ENDPOINT` is unset, `initTelemetry` cleanly no-ops while JSON logs remain available on stdout.

### Health Checks & Graceful Shutdown with Active Streams

**Decision:**

- **`GET /healthz`** — process liveness only (`200 { status: "ok" }`, `Cache-Control: no-store`). Intentionally decoupled from Redis so brief Redis blips do not trigger cascading container restart loops.
- **`GET /readyz`** — returns `503` if `isShuttingDown` is true or Redis `PING` fails/exceeds `500 ms`; returns `200` when ready to serve traffic ([health.ts](packages/server/src/routes/health.ts)).
- **`SIGTERM`/`SIGINT` sequence** ([server.ts](packages/server/src/server.ts)):
  1. Set `isShuttingDown = true` (`/readyz` immediately returns `503`).
  2. Arm a `SHUTDOWN_TIMEOUT_MS` (`10 s`, under Docker's `15 s` `stop_grace_period`) hard exit timer.
  3. Call `sseHub.closeAll()`: stops keepalives, sends each SSE client a randomized `retry: <500..2500>\n\n` frame, and ends the stream.
  4. Call `server.close()` and `server.closeIdleConnections()` to drain in-flight HTTP requests.
  5. Gracefully close Redis Pub/Sub and primary Redis clients (`QUIT`).
  6. Flush pending OpenTelemetry spans and metrics via `telemetry.shutdown()` before exiting `0`.

**Why:** Node.js `server.close()` hangs indefinitely on open SSE responses until `SIGKILL`. Explicitly ending SSE streams with randomized `retry` jitter guarantees clean shutdown in <1–2 s with flushed telemetry while spreading client reconnects to avoid thundering herds (and `cver` ensures zero missed pixels during the 0.5–2.5 s reconnect).

### CI/CD, Reverse Proxy & Live Deployment

**Decision:**

- **Reverse Proxy:** Caddy ([ops/Caddyfile](ops/Caddyfile)) provides automatic Let's Encrypt HTTPS, HTTP/2 multiplexing, gzip compression for JSON/assets, and unbuffered SSE streaming (`flush_interval -1`) in 12 lines while keeping Node.js a plain HTTP server.
- **CI Pipeline ([.github/workflows/ci.yml](.github/workflows/ci.yml)):** Runs `check` (oxlint, oxfmt, tsc, unit tests) → parallel `integration` (real Redis service container) and `e2e` (Playwright Chromium + Redis) → `docker` (multi-stage `linux/amd64` build pushed to GHCR on `main` as `sha-<commit>` and `latest`).
- **Live Deployment ([.github/workflows/deploy.yml](.github/workflows/deploy.yml)):** Deployed live at https://canvas.compress.cat/ on a single Hetzner Linux VPS (`2 vCPU, 2 GB RAM + 2 GB swapfile, 40 GB SSD`) running 3 containers (`redis` capped at 768 MB / `maxmemory 512mb`, `app` 512 MB, `caddy` 256 MB). Manual `workflow_dispatch` accepts an immutable `image_tag`, syncs `docker-compose.yml` and `ops/` (excluding `ops/grafana/`), pulls from GHCR, reloads Caddy, and verifies both internal and external HTTPS `/readyz`.

**Trade-off:** Single-VPS `docker compose up -d` incurs a brief ~1–2 s pause during container replacement (mitigated by jittered SSE reconnect + `cver` catch-up). Zero-downtime rolling deploys require running 2+ app replicas behind a load balancer.

---

## 5. Scaling Path (50,000 Concurrent Players)

### Target Workload Assumptions

At **50,000 concurrent players** with `COOLDOWN_MS = 5000`:

- **Concurrent connections:** 50,000 long-lived HTTP/2 SSE streams.
- **Write throughput:** Up to `~10,000 pixels/sec` theoretical ceiling (realistically `2,000–6,000 writes/sec` sustained, with sharp bursts on contested hotspots like `(0, 0)`).
- **Read throughput:** High spikes during join/reconnect waves and pan storms (`QUERY /api/chunks` fetching 12–20 chunks per viewport).
- **Canvas footprint:** Tens to hundreds of thousands of active chunks over multi-day events.

### What Breaks First (in Order)

1. **Single-VPS RAM & SSE connection limits (~5,000–8,000 clients):** Each open SSE stream consumes ~45–55 KB across Caddy and Node.js. 50,000 streams require ~2.2–2.7 GB of RAM—exhausting the `512 MB` `app` cap and `256 MB` `caddy` cap (and the 2 GB VPS itself) long before 50k.
2. **Node.js single-threaded fan-out CPU & slow consumers:** On a hotspot chunk viewed by 10,000+ players at 3,000 writes/sec, calling `res.write()` per pixel per client generates 30M writes/sec of event-loop work and risks unbounded write-buffer growth on slow mobile connections (backpressure is not yet bounded in `sse.ts`).
3. **Stateful `PUT /api/stream/:clientId/viewport` on multi-instance scale-out:** As soon as a second Node.js instance is added, `clients` lives in process memory—without sticky routing (or routing by instance ID), a `PUT /viewport` hitting the wrong instance returns `404` and triggers unnecessary stream reopens.
4. **Global Redis Pub/Sub (`pixels:updates`) fan-out amplification:** With `N` Node.js instances subscribed to one global channel, every instance receives, parses, and discards `100%` of global writes (`N × write_rate`), burning CPU and Redis egress bandwidth.
5. **Single Redis RAM & command ceiling:** `maxmemory 512mb` holds ~60k chunks before `noeviction` rejects writes; `BGSAVE` fork CoW spikes risk OOM under heavy write load; and combined `SET NX` + Lua writes + `MGET` viewport reads + Pub/Sub fan-out eventually saturate Redis's single command thread.
6. **Observability volume & cardinality:** 100% trace sampling on `POST /api/pixels` at 5k–10k RPS overwhelms OTLP exporters and SaaS ingestion quotas.

### Staged Evolution Architecture

#### Stage 1 — Horizontal App Tier & Backpressure (5k → 25k players) — Implemented

- **Stateless API + Horizontal SSE Fleet:** Multiple Node.js instances (`deploy.replicas` in [docker-compose.scale.yml](docker-compose.scale.yml)) behind Caddy with dynamic DNS discovery (`dynamic a`) and raised `ulimit -n`.
- **Sticky routing for `PUT /api/stream/:clientId/viewport`:** Caddy applies `lb_policy cookie lb_node` on `/api/stream*` so viewport updates hit the exact instance holding that SSE stream—zero cross-node coordination needed—while `POST /api/pixels` and `QUERY /api/chunks` stay `least_conn` balanced.
- **SSE micro-batching, slow-consumer eviction & smoothed keepalives:** Per-chunk `100 ms` micro-batching (`data: p1\ndata: p2\n\n`) cuts syscalls and DOM events by 10–50× on hotspots; clients exceeding `64 KB` `writableLength` are evicted cleanly and recover via `cver` delta sync; 60-slot keepalives eliminate 15 s event-loop spikes.
- **OTel sampling & multi-replica identity:** `service.instance.id` prevents Prometheus series collisions across replicas, and scale compose sets `OTEL_TRACES_SAMPLER=parentbased_traceidratio` (`0.01`) + `LOG_LEVEL=warn`.

#### Stage 2 — Redis Vertical Scaling, Read Replicas & Regional Pub/Sub (25k → 50k+ players)

- **Scale Redis vertically + add Read Replicas:** Move Redis to a dedicated high-memory host (e.g., 16–32 GB RAM, leaving >50% headroom for `BGSAVE` CoW) and route `QUERY /api/chunks` (`MGET cver` + `MGET chunk`) to read replicas. Slight replica lag (a few milliseconds) is completely safe because clients subscribe first and reconcile via `cver` versions.
- **Eliminate global Pub/Sub broadcast waste:** Partition Pub/Sub by coarse spatial super-chunks (e.g., `8×8` chunk regions → `pixels:region:{rx}:{ry}`). Each Node.js instance subscribes only to regions currently viewed by its local SSE clients (using reference counts), slashing cross-node Pub/Sub traffic without per-chunk subscribe churn on every pan.

#### Stage 3 — Sharding, Cold Tiering & Abuse Resistance (Beyond 50k / Multi-Region)

- **Redis Cluster (zero key redesign):** Because keys are already hash-tagged (`chunk:{cx:cy}`, `cver:{cx:cy}`) and `cooldown:{playerId}` is decoupled into step 1, migrating to Redis Cluster + Sharded Pub/Sub (`SPUBLISH`/`SSUBSCRIBE`) distributes both write CPU and memory linearly across shards.
- **Cold-chunk tiering & edge caching:** Periodically archive untouched chunks (`LRU`/idle TTL) from Redis to object storage (S3/R2) and lazy-load them back on cache miss, removing the RAM ceiling on canvas age/area. Add CDN/edge caching for immutable snapshot tiles or zoomed-out mipmaps if `minZoom` is relaxed later.
- **Anti-abuse at scale:** Swap cookie issuance for OAuth/OIDC accounts (keeping `cooldown:{playerId}` unchanged) and add edge WAF / bot challenges (e.g., Turnstile) to defeat cookie-clearing scripts.

---

## 6. Tech Stack & Frontend Architecture

### Monorepo & Runtime Stack

**Decision:** TypeScript ESM `npm` workspaces (`packages/shared`, `packages/server`, `packages/web`) using Express 5 + `ioredis` + `zod` + `pino` + OpenTelemetry on the backend, vanilla HTML5 `<canvas>` + TypeScript + Vite (zero UI framework) on the frontend, and built-in `node:test` + `@playwright/test` for testing.

**Rationale & Trade-offs:**

- Sharing constants, `pixelToChunk` bitfield math, SSE wire parsers, and `zod` schemas in `@infinite-canvas/shared` eliminates drift between server, browser, tests, and simulator.
- Express 5 handles routing, `1 KB` JSON body limits, static serving, and async error propagation while exposing raw `ServerResponse` for SSE and `http.Server` for graceful shutdown.
- Node.js has a larger container image and higher per-connection memory footprint than Go/Rust, traded for single-language velocity and shared runtime validation.

### Browser Rendering & Optimistic UX

**Decision:** Vanilla HTML5 `<canvas>` with per-chunk `OffscreenCanvas(128, 128)` caches, a 1,024-chunk `Map`-based LRU cache (~74 MB max), on-demand `requestAnimationFrame` rendering (`needsRedraw` flag, 0% idle CPU), 150 ms debounced viewport sync, URL hash navigation (`#x,y,z`), and optimistic pixel placement with version-guarded rollback ([cache.ts](packages/web/src/cache.ts), [optimistic.ts](packages/web/src/optimistic.ts), [renderer.ts](packages/web/src/renderer.ts)).

**Key Trade-offs:**

- Each cached chunk holds 8 KB bitfield + 64 KB RGBA bitmap (~72 KB); evicting entries beyond 1,024 explicitly zeroes `canvas.width = canvas.height = 0` to release GPU backing stores while skipping chunks inside the active viewport.
- Optimistic painting delivers 0 ms perceived latency over remote VPS RTT; on `429` or network failure, rollback restores `prevColor` **only** if no newer SSE update overwrote that coordinate in the meantime.

---

## 7. Developer Experience, Testing & Load Simulation

**Decision:** Provide single-command workflows via [Makefile](Makefile) (`make run`, `make test`, `make lint`, `make simulate`, `make simulate-stress`), three-tier mock-free testing, and a dual-mode bot simulator ([scripts/simulate.ts](scripts/simulate.ts)):

- **Unit tests (`node:test`):** Pure logic tests with zero mocks in `packages/{shared,server,web}/tests/`.
- **Integration tests (`node:test`):** Real Express + real Redis tests in `tests/integration/` covering all routes, Lua writes, cooldown rollback, SSE Pub/Sub fan-out, and 20-way parallel cooldown concurrency races.
- **E2E tests (`@playwright/test`):** Real Chromium tests in `tests/e2e/` covering canvas drawing, cooldown rejection UI, hash navigation, and two-tab live SSE sync.
- **Load simulator (`make simulate` / `make simulate-stress`):** `MODE=mixed` (default: 70% normal painters + 30% cooldown spammers + SSE viewers) populates realistic metrics/traces out of the box; `MODE=stress` drives unthrottled RPS load.

---

## 8. Intentional v1 Shortcuts & Upgrade Paths

| Shortcut in v1                                   | Why Accepted Now                                               | Upgrade Path                                                  |
| ------------------------------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------- |
| Cookie-only identity (`player_id`)               | Zero signup friction; supports NAT & multi-bot simulation      | Replace cookie issuance with OAuth/OIDC + edge WAF            |
| Redis-only storage (`maxmemory 512mb`)           | Zero cache/DB sync complexity; holds ~60k chunks (~1B px)      | Vertical RAM + Read Replicas → Redis Cluster + S3/R2 archival |
| 16 colors (`u4` bitfield) & `minZoom = 4`        | Halves RAM/bandwidth; avoids LOD/mipmap pipeline               | Migrate `u4 → u8` chunks; add pre-aggregated overview mipmaps |
| Single global Pub/Sub channel (`pixels:updates`) | Zero `SUBSCRIBE`/`UNSUBSCRIBE` churn on pan at single/few-node | Spatial super-chunk channels (`pixels:region:{rx}:{ry}`)      |
| `QUERY /api/chunks` HTTP method                  | Clean idempotent semantics with JSON body (`known` map)        | Alias/fallback to `POST /api/chunks/query` for legacy proxies |
| Single-VPS `docker compose` deploy (~1–2 s gap)  | Fits 2 GB VPS cleanly; jittered SSE + `cver` hides gap         | 2+ stateless app replicas behind L7 LB with rolling deploys   |
