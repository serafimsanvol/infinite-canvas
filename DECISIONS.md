# Architecture Decisions

Concise decisions, trade-offs, and 50k-player scaling path for **Collaborative Infinite Canvas** (https://canvas.compress.cat/). For topology and sync diagrams, see [README.md](README.md).

---

## 1. Data & Storage

### `128×128` 4-Bit Redis Chunks

- **Choice:** Partition the `int32` grid (`[-2^31, 2^31 - 1]`) into `128×128` chunks (`chunk:{cx:cy}`, `BITFIELD SET u4`, 8 KB each) paired with monotonic versions (`cver:{cx:cy}`) and a 16-color palette (`0` = empty white).
- **Why:** Sparse by default (0 B for untouched areas), `O(1)` coordinate mapping (`floor(x / 128)`), single-slot `{cx:cy}` hash tags for Redis Cluster Lua scripts, and `2 × MGET` viewport reads.
- **Trade-off:** 0.5 B/pixel & ~1–2 ms viewport reads vs 16-color cap (`u4 → u8` migration if expanded) & single-key serialization on hotspot chunks.

| Option                                  | Viewport Read (`1920×1080`, `minZoom=4`) | Single Write | Key Trade-off                                      |
| --------------------------------------- | ---------------------------------------- | ------------ | -------------------------------------------------- |
| **`128×128` 4-bit `BITFIELD` (chosen)** | 12–20 keys (`2 × MGET`)                  | `O(1)` Lua   | 8 KB/chunk; `u4 → u8` needed past 16 colors        |
| Per-pixel keys / Redis Hash             | 130k+ lookups / scan                     | `O(1)`       | ~60–100 B/pixel overhead                           |
| PostgreSQL / PostGIS                    | Spatial index query                      | Upsert + WAL | Durable, higher write latency + cache-sync layer   |
| Smaller chunks (`32×32`)                | 150–250 keys                             | `O(1)`       | Less cold read waste, higher key/metadata overhead |

### Redis Single-Store Persistence

- **Choice:** Redis as sole source of truth with `AOF everysec` + `RDB` preamble ([ops/redis.conf](ops/redis.conf)), `maxmemory 512mb`, and `maxmemory-policy noeviction`.
- **Why:** Eliminates cache/DB dual-write bugs while keeping Node.js stateless; `noeviction` prevents silent art loss when RAM fills.
- **Trade-off:** Zero sync complexity vs up to 1 s data loss on hard crash (`everysec`), explicit write failures at 512 MB (~60k chunks), and `BGSAVE` fork CoW spikes.

### Zoom & Request Guardrails

- **Choice:** `minZoom = max(4, sqrt((W * H) / 150_000))`, `maxZoom = 40`, `MAX_CHUNKS_PER_REQUEST = 36`, `1 KB` JSON body cap.
- **Why:** Bounds worst-case viewport fetch (~288 KB raw) and protects server/Redis from oversized queries without v1 mipmaps.
- **Trade-off:** Bounded bandwidth & simple v1 rendering vs no 1:1 CSS zoom-out or world minimap until overview tiles exist.

---

## 2. Identity & Cooldowns

### Signed Cookie Identity

- **Choice:** Automatic `HttpOnly; SameSite=Lax` (`Secure` in prod) cookie `player_id=<uuid>.<HMAC-SHA256>`, verified via `crypto.timingSafeEqual`; `COOKIE_SECRET` required in prod. `PUT /api/stream/:clientId/viewport` checks `player_id` ownership.
- **Why:** Zero signup friction, prevents spoofing, works across shared NAT/Wi-Fi and multi-bot tests, and keeps `cooldown:{playerId}` ready for OAuth/OIDC swap.
- **Trade-off:** Frictionless UX & NAT support vs cookie clearing / incognito bypasses cooldown in v1.

### Two-Step Atomic Cooldown & Write

- **Choice:** Split write into two Redis ops ([cooldown.ts](packages/server/src/redis/cooldown.ts), [chunks.ts](packages/server/src/redis/chunks.ts)):
  1. `SET cooldown:{playerId} 1 PX {cooldownMs} NX` (losers query `PTTL` → `429` + `Retry-After`; retries once if `PTTL <= 0`).
  2. Single-slot Lua on `{chunk:{cx:cy}, cver:{cx:cy}}`: `BITFIELD SET u4` + `INCR cver` + `PUBLISH`.
  3. Best-effort `DEL cooldown:{playerId}` rollback if step 2 fails.
- **Why:** `SET NX PX` / `PTTL` prevents N-way same-player races without wall clocks (`Date.now()`); splitting step 1 from step 2 avoids Redis Cluster `CROSSSLOT` errors.
- **Trade-off:** Cluster-safe keys & clock-skew immunity vs +1 Redis RTT (~1 ms) and best-effort rollback window.

---

## 3. Real-Time & Sync

### SSE over HTTP/2 + HTTP Control Plane

- **Choice:** `GET /api/stream` (SSE over HTTP/2) for server push, paired with `QUERY /api/chunks` (JSON + base64), `POST /api/pixels`, and `PUT /api/stream/:clientId/viewport`. `: keepalive\n\n` every `15 s`; Caddy `flush_interval -1`.
- **Why:** Shares one HTTP/2 TCP+TLS connection with REST, keeps native `429` + `Retry-After` + OTel spans, and gives built-in `EventSource` reconnect with `retry:` jitter.
- **Trade-off:** Lower connection overhead & native HTTP/OTel semantics vs unidirectional push (needs `PUT /viewport`) and ~20–30% text framing overhead vs binary WebSockets.

| Factor              | **SSE over HTTP/2 (chosen)**         | WebSockets                        | Polling                     |
| ------------------- | ------------------------------------ | --------------------------------- | --------------------------- |
| **Connection cost** | Shared TCP+TLS (~45–55 KB)           | Separate upgrade (~70–90 KB)      | Repeated handshakes / holds |
| **HTTP & OTel**     | Native `429` / `Retry-After` / spans | Custom framing & span propagation | Native HTTP, high churn     |
| **Reconnect**       | Built-in `EventSource` + `retry:`    | Custom backoff + `ws` dep         | Stateless, poor latency     |
| **Wire format**     | Compact CSV (`x,y,c,cx,cy,ver`)      | Binary (~11 B/px), bidirectional  | Highest overhead            |

### Gap-Free Subscribe-First Sync (`cver`)

- **Choice:** Open SSE first and buffer incoming events while `QUERY /api/chunks` runs with `{ known: { "cx:cy": ver } }`; server `MGET`s `cver` first and returns only chunks where `serverVer > known[id]`; drain buffer dropping `event.ver <= chunk.ver` and applying `event.ver > chunk.ver` ([network.ts](packages/web/src/network.ts)).
- **Why:** Eliminates missed updates and stale overwrites across initial load, pan, and reconnect without a global sequence bottleneck.
- **Trade-off:** Gap-free incremental sync vs ~50 B/chunk `cver` overhead and `QUERY` verb compatibility risk behind legacy proxies (fallback: `POST /api/chunks/query`).

### In-Memory Fan-Out & `50 ms` Per-Chunk Micro-Batching

- **Choice:** One Redis Pub/Sub subscription (`pixels:updates`) per Node.js process, in-memory inverted index `Map<"cx:cy", Set<SseClient>>`, and `50 ms` per-chunk micro-batching (`SSE_BATCH_MS = 50`) flushing concatenated SSE frames in one `res.write()` ([sse.ts](packages/server/src/realtime/sse.ts)).
- **Why:** Zero Redis `SUBSCRIBE`/`UNSUBSCRIBE` churn on pan; cuts hotspot syscalls and event-loop overhead 10–50× with zero client wire-format changes.
- **Trade-off:** Low CPU/syscall pressure & zero pan churn vs +0–50 ms broadcast latency and unbounded slow-consumer buffers (deferred to Stage 1).

---

## 4. Frontend, Stack & Testing

### Vanilla `<canvas>` + `OffscreenCanvas` LRU

- **Choice:** Zero-framework TypeScript frontend ([packages/web/src/](packages/web/src/)): per-chunk `OffscreenCanvas(128, 128)`, 1,024-chunk `Map` LRU (~74 MB cap, zeroing canvas dimensions on eviction while pinning visible chunks), on-demand `rAF` (`needsRedraw`), `150 ms` debounced viewport sync, URL hash (`#x,y,z`), and optimistic paint with version-guarded rollback.
- **Why:** 0% idle CPU, 0 ms perceived paint latency over remote RTT, and bounded GPU/RAM footprint without framework overhead.
- **Trade-off:** Tight render/memory control vs manual DOM/UI state management.

### Monorepo Stack & Mock-Free Verification

- **Choice:** Node.js ESM TypeScript workspaces (`@infinite-canvas/shared`, `server`, `web`), Express 5, `ioredis`, `zod`, `pino`, Vite; mock-free unit (`node:test`), real-Redis integration (`tests/integration/`), Playwright E2E (`tests/e2e/`), and multi-worker load simulator ([scripts/simulate.ts](scripts/simulate.ts)).
- **Why:** Shared math/schemas prevent client-server drift; real-Redis + real-browser tests catch protocol/race bugs mocks hide.
- **Trade-off:** Single-language velocity & high test fidelity vs heavier Node.js per-connection RAM than Go/Rust.

---

## 5. Ops, Observability & Shutdown

### OpenTelemetry & Dual Pipeline

- **Choice:** `@opentelemetry/sdk-node` OTLP HTTP (`/v1/traces`, `/v1/metrics`) + `pino` JSON logs with auto-injected `trace_id`/`span_id` ([otel.ts](packages/server/src/otel.ts), [logger.ts](packages/server/src/logger.ts)). Local `grafana/otel-lgtm` overlay; prod exports directly to Grafana Cloud Free Tier.
- **Signals:** HTTP + Redis/cooldown custom traces; canvas domain metrics (`pixels_placed`, `cooldown_rejections`, `active_sse_clients`, `broadcast_latency_ms`, `viewport_chunks_fetched`), HTTP RED, Node.js runtime (`eventloop_delay`, memory, GC), and Redis client/`INFO` gauges.
- **Trade-off:** Zero monitoring containers on prod VPS & identical Grafana dashboard JSON vs 100% trace sampling hitting SaaS quotas at high RPS (needs head/tail sampling in Stage 1).

### Health Probes & Graceful SSE Shutdown

- **Choice:** `/healthz` checks process liveness only (decoupled from Redis); `/readyz` fails `503` on `isShuttingDown` or Redis `PING` timeout (`500 ms`). On `SIGTERM`/`SIGINT`: set `isShuttingDown`, arm `10 s` hard timer, `sseHub.closeAll()` with randomized `retry: 500..2500` jitter, `server.close()`, Redis `QUIT`, `telemetry.shutdown()` ([server.ts](packages/server/src/server.ts)).
- **Why:** Decoupled `/healthz` avoids cascading restart loops on Redis blips; explicit SSE close prevents `server.close()` from hanging until `SIGKILL`, while `retry` jitter prevents reconnect thundering herds.
- **Trade-off:** Clean <2 s shutdown with flushed telemetry vs ~1–2 s single-VPS deploy gap (hidden by jittered reconnect + `cver` catch-up).

### Reverse Proxy & Deployment

- **Choice:** Caddy ([ops/Caddyfile](ops/Caddyfile)) for TLS, HTTP/2, gzip, and unbuffered SSE; single Hetzner VPS (`2 vCPU, 2 GB RAM`: `redis` 768 MB / `maxmemory 512mb`, `app` 512 MB, `caddy` 256 MB); GitHub Actions CI + immutable GHCR tag deploy.
- **Trade-off:** Minimal ops footprint & automatic HTTPS vs single-VPS deploy pause (zero-downtime requires 2+ replicas behind an L7 LB).

---

## 6. Scaling to 50,000 Concurrent Players

### What Breaks First (in Order)

1. **Single-VPS RAM & SSE limits (~5k–8k clients):** ~45–55 KB/stream (~2.2–2.7 GB at 50k) exhausts `caddy` (`256 MB`), `app` (`512 MB`), and the 2 GB VPS.
2. **Slow-consumer backpressure:** Even with `50 ms` micro-batching, stalled mobile sockets grow Node.js write buffers unboundedly without `writableLength` eviction.
3. **Stateful `PUT /viewport` on scale-out:** Adding a 2nd Node.js instance breaks round-robin `PUT /api/stream/:clientId/viewport` (`404` → stream reopen churn).
4. **Global Redis Pub/Sub amplification:** `N` Node.js nodes on `pixels:updates` receive and discard 100% of global writes (`N × write_rate`).
5. **Single Redis RAM, CoW & CPU + OTel volume:** `512mb` `noeviction` fills (~60k chunks), `BGSAVE` CoW risks OOM, single command thread saturates, and 100% trace sampling overwhelms OTLP quotas.

### Staged Evolution

- **Stage 1 — Horizontal App Fleet & Backpressure (5k → 25k):**
  - Run 6–10 Node.js instances (~5k–8k SSE each) behind an L7 LB (HAProxy/Envoy) with raised `ulimit -n`.
  - Prefix `clientId` with `instanceId` (or L7 cookie sticky routing) so `PUT /viewport` hits the owning SSE node with zero cross-node state.
  - Monitor `res.write()` / `writableLength` to drop slow consumers (they recover via `cver` delta sync).
  - Switch OTel traces to 1–5% baseline + 100% error/slow sampling; keep metrics 100% aggregated.
- **Stage 2 — Dedicated Redis, Read Replicas & Regional Pub/Sub (25k → 50k):**
  - Move Redis to dedicated high-RAM host (16–32 GB, >50% headroom for `BGSAVE` CoW) and route `QUERY /api/chunks` to Read Replicas (millisecond replica lag is safe via subscribe-first + `cver`).
  - Partition Pub/Sub into `8×8` spatial regions (`pixels:region:{rx}:{ry}`); nodes subscribe with ref-counting only to viewed regions.
- **Stage 3 — Sharding, Cold Tiering & Anti-Abuse (50k+):**
  - Migrate to Redis Cluster + Sharded Pub/Sub (`SPUBLISH`/`SSUBSCRIBE`) with zero key redesign (`{cx:cy}` tags + decoupled step-1 cooldown already in place).
  - Archive idle chunks to S3/R2 and lazy-load on miss to remove the RAM ceiling; add CDN/mipmap tiles if `minZoom` is relaxed.
  - Swap cookie issuance to OAuth/OIDC (keeping `cooldown:{playerId}`) + edge WAF / bot challenges.

---

## 7. v1 Shortcuts & Upgrade Paths

| Shortcut in v1                   | Why Accepted Now                         | Upgrade Path                                          |
| -------------------------------- | ---------------------------------------- | ----------------------------------------------------- |
| Cookie-only `player_id`          | Zero signup friction; works behind NAT   | OAuth/OIDC + edge WAF                                 |
| Redis-only (`maxmemory 512mb`)   | Zero cache/DB sync bugs (~60k chunks)    | Dedicated RAM + Read Replicas → Cluster + S3/R2       |
| 16 colors (`u4`) & `minZoom = 4` | 0.5 B/px; avoids mipmap pipeline         | `u4 → u8` migration; overview mipmaps                 |
| Single global `pixels:updates`   | Zero pan subscribe churn on 1 node       | `8×8` regional channels (`pixels:region:{rx}:{ry}`)   |
| No slow-consumer eviction        | Simple delivery at small/medium scale    | `res.write()` / `writableLength` drop + `cver` resync |
| `QUERY /api/chunks` verb         | Clean idempotent body (`known` map)      | `POST /api/chunks/query` fallback                     |
| Single-VPS deploy (~1–2 s gap)   | Fits 2 GB VPS; jitter + `cver` hides gap | 2+ app replicas behind L7 LB (rolling deploys)        |
