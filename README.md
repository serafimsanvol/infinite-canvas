# Collaborative Infinite Canvas

Real-time collaborative pixel canvas on an unbounded `int32` 2D grid (`128×128` 4-bit chunks, 16-color palette, per-player cooldowns, SSE over HTTP/2, Redis persistence, and OpenTelemetry observability).

**Live:** https://canvas.compress.cat/

## System & Data Flow

```mermaid
flowchart TD
    browser["Browser Client (HTML5 Canvas + OffscreenCanvas LRU)"]
    caddy["Caddy Reverse Proxy (HTTPS + HTTP/2 + gzip)"]

    subgraph app["Node.js Service (TypeScript + node:http)"]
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

Detailed decisions and trade-offs live in `.decisions/`:

- [01-stack-and-canvas.md](.decisions/01-stack-and-canvas.md) — TypeScript (`node:http`, `node:test`), vanilla `<canvas>`, 16-color palette, `minZoom = 4` (150k visible pixel cap)
- [02-storage-and-chunks.md](.decisions/02-storage-and-chunks.md) — Redis-only persistence (`AOF everysec` + `RDB`), `128×128` 4-bit chunks, `int32` coordinates
- [03-realtime-and-api.md](.decisions/03-realtime-and-api.md) — SSE over HTTP/2, per-chunk version sync (`cver:{cx:cy}`), HTTP API contract (JSON + base64)
- [04-identity-and-cooldowns.md](.decisions/04-identity-and-cooldowns.md) — Signed `HttpOnly` cookie `player_id`, 2-step atomic Redis cooldown, clock-skew immunity
- [05-frontend.md](.decisions/05-frontend.md) — `OffscreenCanvas` chunk cache, 1,024-chunk LRU eviction, optimistic placement with safe rollback
- [06-ops-and-observability.md](.decisions/06-ops-and-observability.md) — OpenTelemetry (local `otel-lgtm` + prod Grafana Cloud), `/healthz` & `/readyz`, graceful shutdown, Caddy + CI/CD + Hetzner VPS, tests & load simulator
