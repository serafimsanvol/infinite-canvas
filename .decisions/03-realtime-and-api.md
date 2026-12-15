# 03. Real-Time Protocol, Sync & HTTP API

## Real-Time Transport

**Decision:** Use Server-Sent Events (SSE) over HTTP/2 (`GET /api/stream`) for real-time pixel updates alongside standard HTTP REST endpoints (`POST /api/pixels`, `QUERY /api/chunks`).

**Rationale:**

- Multiplexes the live stream and REST requests over a single TCP+TLS connection under HTTP/2, saving ~30–40% server RAM per client (~45–55 KB vs ~70–90 KB for HTTP/2 REST + separate WebSocket) and avoiding the HTTP/1.1 6-connection limit.
- Fits the HTTP-status cooldown requirement (`429 Too Many Requests`) and standard OTel HTTP tracing cleanly.
- Provides built-in browser reconnect (`EventSource`) without extra WebSocket dependencies.

**Trade-offs:**

- Text-only framing adds payload overhead (~22 B compact CSV vs ~11 B binary WebSocket per pixel — ~20–30% more unbatched due to TCP/TLS/H2 headers, ~1.7–2× when batched).
- One-way transport requires a lightweight `PUT /api/stream/:clientId/viewport` request (or debounced stream reopen over HTTP/2) when the viewport changes.

## Real-Time Synchronization & Broadcast Filtering

**Decision:** Use subscribe-first with per-chunk monotonic versions (`cver:{cx:cy}`) for gap-free sync and incremental reconnects, combined with a single Redis Pub/Sub channel filtered by each client's viewport chunk bounding box in Node.js memory (`Map<"cx:cy", Set<Client>>`).

**Mechanism:**

- **Atomic chunk write (Redis Lua):** Updates the 4-bit pixel in `chunk:{cx:cy}`, increments `cver:{cx:cy}`, and publishes `{ x, y, c, cx, cy, ver }` to Redis Pub/Sub.
- **Initial load:** Client opens SSE first and buffers incoming pixel events, then fetches visible chunks (`QUERY /api/chunks`) returning `{ cx, cy, ver, data }`. Client renders chunks, drops buffered events with `event.ver <= chunk.ver`, and applies events with `event.ver > chunk.ver`.
- **Incremental reconnect / pan:** Client sends its cached chunk versions in `known`; server checks `MGET cver:...` and returns 8 KB payloads only for changed chunks (0 bytes for unchanged chunks).
- **Viewport filtering:** Each Node.js instance holds one Redis Pub/Sub subscription and forwards events only to SSE clients subscribed to `(cx, cy)`.

**Trade-offs:**

- Eliminates both missed updates and stale overwrites without a global `INCR` bottleneck, keeping chunks independently shardable.
- Adds ~50 bytes per chunk in Redis for version metadata and requires sending cached versions on reconnect.
- Single global Pub/Sub channel avoids Redis `SUBSCRIBE`/`UNSUBSCRIBE` churn on pan, at the cost of parsing global traffic per Node instance under very high write volume.

## HTTP API Contract & Chunk Payload

**Decision:** Keep the API surface minimal without a separate `/api/config` endpoint; use `QUERY /api/chunks` with a JSON request body and JSON + base64 chunk payloads, and deliver runtime config (`cooldownMs`, `clientId`) inside the SSE `init` event and `POST /api/pixels` responses.

**Endpoints:**

- `QUERY /api/chunks` `{ minCx, maxCx, minCy, maxCy, known? }` → `{ chunks: [{ cx, cy, ver, data: "<base64>" }] }` (only non-empty chunks newer than `known`; server enforces a hard max-chunks cap derived from the 150,000-pixel viewport limit).
- `POST /api/pixels` `{ x, y, color }` → `200 { ver, cooldownMs }` or `429` (`Retry-After`, `{ retryAfterMs }`).
- `GET /api/stream?minCx=&maxCx=&minCy=&maxCy=` → SSE (`event: init` with `{ clientId, cooldownMs }`, pixel updates as `data: x,y,c,cx,cy,ver`).
- `PUT /api/stream/:clientId/viewport` `{ minCx, maxCx, minCy, maxCy }` → updates viewport subscription in place without reopening the stream.
- `GET /healthz`, `GET /readyz`.

**Trade-offs:**

- **No `/api/config`:** Saves 1 startup HTTP round-trip; static constants (`palette`, `chunkSize`, `minZoom`) live in client/server definitions while env-driven `cooldownMs` arrives via SSE `init` and pixel responses.
- **`QUERY /api/chunks` vs `GET` / `POST`:** Safe and idempotent like `GET`, accepts a structured JSON body without string-to-int query coercion or URL length limits, and reuses `viewportBoundsSchema` directly; trades some middlebox compatibility with restrictive legacy proxies/WAFs.
- **JSON + base64 vs custom binary:** Adds +33% pre-compression overhead (8 KB → 10.7 KB per chunk, compressing well under Caddy gzip) in exchange for zero custom binary parser code and easy inspection in DevTools and tests.
