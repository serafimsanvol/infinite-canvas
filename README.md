# Collaborative Infinite Canvas

Real-time collaborative pixel canvas on an unbounded `int32` 2D grid (`128×128` 4-bit chunks, 16-color palette, per-player cooldowns, SSE over HTTP/2, Redis persistence, and OpenTelemetry observability).

**Live:** https://canvas.compress.cat/

## Quick Start

### Docker Compose (Recommended)

Starts Redis, the Node.js server, Caddy (`http://localhost:8080`), and local Grafana/OTel (`http://localhost:3001`):

```bash
make run   # build and start full local stack
make down  # stop stack
```

### Local Development (Node.js `>=26.15.0` + Redis)

```bash
npm ci
make dev-server  # API server on http://localhost:3000 (requires Redis on localhost:6379)
make dev-web     # Vite dev server on http://localhost:5173 (proxies /api to :3000)
```

Production build and start without Docker:

```bash
npm run build
npm start
```

## Load & Stress Testing

Requires `npm ci && npm run build:shared` once on the host. Runs [scripts/simulate.ts](scripts/simulate.ts) against `TARGET_URL` (`http://localhost:8080` via `make`, `http://127.0.0.1:3000` via `npm run simulate`):

```bash
make simulate         # mixed traffic: 70% normal painters, 30% cooldown spammers, SSE viewers (15s)
make simulate-stress  # alias for stress-combined (60s)
make stress-writes    # 128 unthrottled anonymous writers (Redis Lua + Pub/Sub ceiling)
make stress-reads     # 128 chunk readers, 36-chunk cold & warm pan storms (auto-seeds 8x8 grid)
make stress-sse       # 1,500 SSE viewers on hotspot chunk (0,0) + 20 writers (fan-out ceiling)
make stress-cooldown  # 128 bots sharing 4 cookies (SET NX + PTTL 429 contention flood)
make stress-combined  # 64 writers + 32 readers + 500 SSE viewers simultaneously
make stress-chunks    # 128 writers hitting unique fresh chunks (Redis 512 MB RAM pressure)
```

Override mode defaults (`DURATION_SEC`, `BOTS`, `READERS`, `VIEWERS`, `RADIUS`, `COOKIES`, `TARGET_URL`, `MODE`):

```bash
DURATION_SEC=30 BOTS=64 make stress-writes
VIEWERS=500 BOTS=10 make stress-sse
```

### Local Multi-Node Scale Testing (10k / 25k / 50k Users)

Starts 4 Node.js replicas behind Caddy (`h2c` HTTP/2 + sticky `/api/stream*` cookies), 2 GB Redis (`maxmemory 1536mb`), raised `nofile` limits, `LOG_LEVEL=warn`, and 1% OTel trace sampling (assign Docker VM ≥10 GB RAM when pushing to 50k):

```bash
make run-scale              # start 4-replica scale stack + Grafana (:3001)
NO_OTEL=1 make run-scale    # start scale stack without otel-lgtm (saves ~1 GB RAM)
make down-scale             # stop scale stack

make simulate-10k           # 10,000 multiplexed HTTP/2 SSE viewers + writers + readers + pans
make simulate-25k           # 25,000 multiplexed HTTP/2 SSE viewers
make simulate-50k           # 50,000 multiplexed HTTP/2 SSE viewers (override HOTSPOT_PCT, APP_REPLICAS, RAMP_SEC)
```

## System & Data Flow

```mermaid
flowchart TD
    browser["Browser Client (HTML5 Canvas + OffscreenCanvas LRU)"]
    caddy["Caddy Reverse Proxy (HTTPS + HTTP/2 + gzip)"]

    subgraph app["Node.js Service (TypeScript + Express 5)"]
        auth["Auth Middleware (HMAC-SHA256 HttpOnly Cookie)"]
        api["HTTP Handlers (/api/chunks, /api/pixels, /healthz, /readyz)"]
        sse["SSE Fan-Out Manager (Map of chunk to clients)"]
        otel["OpenTelemetry SDK (Traces + Metrics)"]
    end

    subgraph redis["Redis (AOF everysec + RDB)"]
        cooldown["cooldown:{playerId} (SET NX PX / PTTL)"]
        chunks["chunk:{cx:cy} + cver:{cx:cy} (4-bit BITFIELD + version)"]
        pubsub["Pub/Sub (pixels:updates)"]
    end

    lgtm["OTLP Backend (Local: grafana/otel-lgtm / Prod: Grafana Cloud)"]

    browser -- "POST /api/pixels, QUERY /api/chunks, PUT /viewport" --> caddy
    caddy -- "HTTP" --> auth
    auth --> api

    api -- "1. Atomic cooldown claim" --> cooldown
    api -- "2. Lua BITFIELD u4 + INCR + PUBLISH" --> chunks
    api -- "MGET chunks & versions" --> chunks
    chunks -- "Publish pixel event" --> pubsub

    pubsub -- "Single global subscription" --> sse
    sse -- "Filtered SSE (x,y,c,cx,cy,ver)" --> caddy
    caddy -- "HTTP/2 SSE stream (flush_interval -1)" --> browser

    otel -- "OTLP HTTP" --> lgtm
    api -. "Spans & metrics" .-> otel
    sse -. "Active clients & broadcast latency" .-> otel
```

## Sync & Pixel Placement Sequence

```mermaid
sequenceDiagram
    participant C as Browser Client
    participant S as Node.js Server
    participant R as Redis

    Note over C,R: Initial Load (Gap-Free Subscribe-First Sync)
    C->>S: GET /api/stream?minCx&maxCx&minCy&maxCy
    S-->>C: event: init (clientId, cooldownMs)
    Note over C: Buffer incoming SSE events while chunks load
    C->>S: QUERY /api/chunks (minCx, maxCx, minCy, maxCy, known)
    S->>R: MGET cver:{cx:cy} then MGET changed chunk:{cx:cy}
    R-->>S: Versions + 8 KB 4-bit chunk buffers
    S-->>C: JSON + base64 changed chunks
    Note over C: Render chunks, drop buffered ver <= chunk.ver, apply ver > chunk.ver

    Note over C,R: Optimistic Pixel Placement & Cooldown
    Note over C: Paint pixel immediately (save prevColor, baseVer)
    C->>S: POST /api/pixels (x, y, color) + signed cookie
    S->>R: SET cooldown:{playerId} 1 PX cooldownMs NX
    alt Cooldown active
        R-->>S: nil + PTTL
        S-->>C: 429 Too Many Requests (Retry-After, retryAfterMs)
        Note over C: Roll back to prevColor if no newer SSE update arrived
    else Cooldown claimed
        R-->>S: OK
        S->>R: Lua: BITFIELD chunk:{cx:cy} + INCR cver:{cx:cy} + PUBLISH
        R-->>S: newVer
        S-->>C: 200 OK (ver, cooldownMs)
        R-->>S: Pub/Sub pixel event (x, y, c, cx, cy, ver)
        S-->>C: SSE push to all clients viewing (cx, cy)
    end
```

## Chunk Grid Layout

![128×128 Chunk Grid (16 Real Blocks Around Origin)](./chunking-grid-128-16.svg)

## Architecture Decisions

Detailed architecture decisions, trade-offs, and the 50,000-player scaling path live in [DECISIONS.md](DECISIONS.md):

- **Canvas representation** — `128×128` 4-bit Redis `BITFIELD` chunks (`int32` coordinates), 16-color palette, `minZoom = 4` (150k visible pixel cap), hybrid Redis persistence (`AOF everysec` + `RDB`)
- **Player identity & cooldowns** — HMAC-SHA256 signed `HttpOnly` cookie `player_id`, 2-step atomic Redis `SET NX PX` + Lua write, `PTTL` clock-skew immunity, failure rollback
- **Real-time protocol & sync** — SSE over HTTP/2, subscribe-first + per-chunk `cver:{cx:cy}` gap-free sync, `QUERY /api/chunks` + JSON/base64 contract
- **Observability & Ops** — OpenTelemetry traces/metrics (local `otel-lgtm` + prod Grafana Cloud), `/healthz` & `/readyz`, graceful shutdown with SSE `retry` jitter, Caddy + GitHub Actions CI/CD + Hetzner VPS
- **Scaling path (50k players)** — Failure order on single VPS and staged evolution (horizontal SSE + micro-batching → Redis vertical + read replicas + regional Pub/Sub → Redis Cluster + cold tiering)
- **Stack, Frontend & DX** — Express 5 monorepo, vanilla `<canvas>` with `OffscreenCanvas` 1,024-chunk LRU cache, optimistic rollback, mock-free 3-tier tests, and load simulator
