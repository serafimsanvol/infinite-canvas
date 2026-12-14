# 04. Player Identity & Cooldowns

## Player Identity

**Decision:** Issue an automatic, server-signed `HttpOnly; SameSite=Lax` cookie (`HMAC-SHA256` over a generated UUID `player_id`) on first interaction, with no login form.

**Rationale:**

- Zero friction for players and reviewers (open page and draw immediately) while keeping the cooldown layer strictly keyed by `player_id`.
- Prevents spoofing another player's ID and supports multiple players behind the same Wi-Fi/NAT (as well as local multi-bot simulation in `make simulate`).

**Trade-offs:**

- Clearing cookies or restarting an incognito session yields a new `player_id` and resets cooldown.
- Accepted intentionally for v1: real multi-account prevention requires full OAuth/OIDC accounts (as in Reddit's r/place), which can later replace cookie issuance without changing the `player_id` cooldown mechanism.

## Cooldown Enforcement & Edge Cases

**Decision:** Enforce per-player cooldowns in two Redis steps:

1. Atomic `SET cooldown:{playerId} 1 PX {cooldownMs} NX` to claim the cooldown slot.
2. Atomic per-chunk Lua update on hash-tagged keys (`chunk:{cx:cy}`, `cver:{cx:cy}`) + `PUBLISH`.

**Mechanics & Edge Cases:**

- **Concurrency / race conditions (same player):** `SET ... NX` guarantees that out of N concurrent requests from the same `player_id`, exactly one succeeds; all others read `PTTL` and receive `HTTP 429 Too Many Requests` with `Retry-After` (seconds) and JSON `{ retryAfterMs }`.
- **Concurrency (different players on same pixel):** No cross-player locking; last-write-wins.
- **Clock skew:** Avoids wall-clock timestamps (`Date.now()`) across app instances or browsers. Redis tracks relative `PX`/`PTTL` durations on its internal monotonic clock, and clients receive only relative `retryAfterMs`.
- **Failure rollback:** If step 2 fails after step 1 succeeds, issue a best-effort `DEL cooldown:{playerId}` so the player is not penalized without placing a pixel.

**Trade-offs:**

- Adds 1 extra Redis round-trip (~1 ms) compared to a single multi-key Lua script — negligible against multi-second cooldowns.
- Keeps `cooldown:{playerId}` decoupled from `chunk:{cx:cy}`, making the design compatible with Redis Cluster sharding from day one.
