# 02. Storage, Persistence & Chunk Layout

## Backend Storage & Persistence

**Decision:** Use Redis as the single source of truth for canvas chunks, cooldowns, and real-time Pub/Sub, with hybrid persistence enabled (`AOF appendfsync everysec` + `RDB` snapshots via `aof-use-rdb-preamble yes`).

**Rationale:**

- Eliminates cache-to-database synchronization bugs and write-behind worker complexity within the 7–8h timebox.
- Keeps backend Node.js instances stateless and horizontally scalable.
- Provides native `O(1)` atomic operations for chunk pixel updates (`BITFIELD`), cooldown enforcement (`SET NX PX`), batch viewport reads (`MGET`), and cross-instance Pub/Sub.
- Fits large canvases in RAM (1 GB holds ~125,000 `128×128` 4-bit chunks ≈ 2 billion pixels).

**Trade-offs & Operations:**

- **Durability:** Accepts up to 1 second of potential data loss on abrupt host/power failure (`everysec`).
- **Backups:** Schedule `BGSAVE` and copy the atomic `dump.rdb` file to external object storage (e.g., S3/R2) during off-peak/night hours to minimize Copy-on-Write (`fork()`) memory spikes.
- **Memory ceiling:** All active chunks must fit in RAM; cold-chunk tiering to PostgreSQL/S3 is deferred to future scaling.

## Chunk Layout & Coordinate System

**Decision:** Partition the infinite grid into `128×128` chunks stored in Redis as hash-tagged keys `chunk:{cx:cy}` (with version key `cver:{cx:cy}`), 4 bits per pixel (`BITFIELD ... SET u4`, 8 KB per chunk), and signed 32-bit integer pixel coordinates (`int32`, `[-2^31, 2^31 - 1]`).

**Rationale:**

- Enables `O(1)` coordinate lookup (`cx = floor(x / 128)`) and single-round-trip viewport fetches via Redis `MGET` (12–20 keys at `minZoom = 4` on Full HD).
- Hash tag `{cx:cy}` guarantees chunk data and chunk version map to the same Redis Cluster slot.
- Keeps untouched areas at zero memory cost (missing keys render as default background).
- Halves Redis RAM and network payload compared to 8-bit buffers while matching the 16-color palette natively via Redis `u4` bitfields.
- `int32` coordinates cover ~4.29B × 4.29B pixels without JS floating-point precision loss.

**Trade-offs:**

- Expanding beyond 16 colors later requires migrating existing 4-bit chunk buffers to 8-bit (`u8`).
- Client must unpack two 4-bit pixels per byte into `OffscreenCanvas` / `ImageData`.
- Cannot enumerate all painted regions globally without maintaining a separate active-chunk index.
