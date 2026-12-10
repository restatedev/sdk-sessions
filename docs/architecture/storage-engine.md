# Tiered SQLite storage engine

How do you run a relational SQLite database up to **10 GiB** per key on top of Restate's key-value object state — keeping tiny 20 KiB databases blazingly fast with zero external dependencies, while letting multi-gigabyte agent histories spill seamlessly to S3, GCS, or Azure?

The answer is the **`state` engine** in `restate-sdk-shared-core`: a log-structured, copy-on-write, two-tier page store built on a minimal 5-operation `KvStore` contract (`get`, `put`, `delete`, `sync`, `keys`).

## The two-layer state model

Every database version `n` is mathematically the fold of two immutable layers anchored by a single mutable commit pointer (`v22/head`):

```text
state(n) = checkpoint(c) + tail(c + 1 .. n)
```

- **The tail (`SE22`):** Every small SQL transaction writes **one** immutable, zstd-compressed diff entry containing only the changed 4 KiB pages (delta-compressed with zstd raw `ref_prefix` against the previous image of each page!) plus any updated named records. That makes single-row commits tiny — often just a few hundred bytes — and commits in **one atomic group**.
- **The checkpoint (`SM22` manifest + packs):** Once the tail reaches **`checkpoint_entries = 128`** commits or **`checkpoint_bytes = 1 MiB`** (tightened further for tiny databases so the tail stays proportional to DB size), the next flush synchronously compacts the tail into an immutable **pack** and writes a new **manifest** (`SM22`), resetting the tail length back to zero.

```mermaid
flowchart TB
    Head["v22/head (SH23 — sole mutable key, preloaded in StartMessage)"]
    Head -->|"checkpoint"| M2["Manifest c2 (SM22)"]
    Head -->|"previous (retained for views!)"| M1["Manifest c1 (SM22)"]
    Head -->|"runs: (first, nonce)"| Tail["Tail Entries c2+1 .. n (SE22, zstd prefix diffs)"]

    M2 --> L0["L0 Packs in Restate KV (64 KiB chunks, < 4 MiB default)"]
    M2 --> L1["L1 Packs in S3 / GCS / Azure (8 MiB multipart, >= 4 MiB)"]
    L0 -.->|"immutable, zero invalidation"| Cache["Process-Local PageCache (foyer: RAM + Disk)"]
    L1 -.->|"range-cached <= 1 MiB"| Cache
```

## Exact storage keys and binary wire formats

Because **every key except `v22/head` is strictly immutable and tagged with a random 64-bit `nonce`**, values never change in place and never need cache invalidation!

| Tier                  | Key pattern                                          | Mutable?                      | Format & chunking                                                                                                                                                                                                        |
| --------------------- | ---------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Restate KV**        | `v22/head` _(or `v22/db/<name>/head` for named DBs)_ | **Yes** (sole commit pointer) | **`SH23`** (reads legacy **`SH22`**): `id`, `frame_pages`, `version`, `checkpoint`, `previous`, `tail_first`, `tail_bytes`, `parts[]`, and `runs: [(first, nonce: u64)]`.                                                |
| **Restate KV**        | `v22/tail/<v>-<nonce:016x>/<part>`                   | No                            | **`SE22`** + checksummed zstd frame (level 3), split into `1 MiB` parts. Contains changed records (≤16 MiB) and ascending 4 KiB page diffs (empty = hole).                                                               |
| **Restate KV**        | `v22/manifest/<v>-<nonce>/<part>`                    | No                            | **`SM22`** + zstd frame (≤1 GiB decoded), split into `64 KiB` parts. Stores the Pack Table `(version, nonce, tier, stored_bytes)`, inline records (≤ `1 KiB`), and file frame/patch maps (zigzag delta-encoded offsets). |
| **Restate KV (L0)**   | `v22/pack/l0/<v>-<nonce>/<part>`                     | No                            | Bundled zstd **4-page frames** (16 KiB raw), **single-page patches**, and >1 KiB records, split into `64 KiB` parts.                                                                                                     |
| **Object Store (L1)** | `<base>/<segment(ns)>/l1/<v>-<nonce>`                | No                            | Single PUT if ≤ `8 MiB`, else multipart upload (`8 MiB` × 4 in flight, aborts on error); ranged GETs; deletes bounded to `32` concurrent ops.                                                                            |

### Four-page frames and single-page patches (bounded read depth)

Inside a pack, the SQLite `"db"` file is grouped into **4-page frames (`frame_pages = 4`, 16 KiB raw)** so zstd exploits compression across neighboring B-tree pages and object-store GETs read contiguous chunks.

Updating a single 4 KiB page inside an existing 16 KiB frame does _not_ automatically rewrite all 4 pages:

- If total patch bytes for a frame satisfy **`patch_bytes × 2 <= stored_frame.len`**, the checkpoint writes a compact **single-page zstd prefix patch** against the base frame.
- Patches are **never chained** — a second patch replaces the first or triggers a full 4-page frame rebuild. That guarantees a **worst-case read depth of 1 frame + 1 patch** no matter how many thousands of times a hot page is updated!

For tiny databases (≤ `prefetch_pages = 16`, i.e., **64 KiB**), opening the key prefetches the entire file in one batch so subsequent queries hit memory immediately.

## L0 → L1 promotion, compaction, and S3-LIST-free GC

### Automatic tier promotion (`RESTATE_SQL_L0_BYTES`)

- Without `RESTATE_SQL_OBJECT_STORE`, all packs stay in Restate KV (`L0`).
- When an L1 store (`s3://`, `gs://`, `az://`, or `file://`) is configured and **`l0_bytes + tail_bytes >= RESTATE_SQL_L0_BYTES`** (default **4 MiB**; set to `0` to place every checkpoint pack in L1), the checkpoint promotes **all** surviving L0 pack data plus new dirty frames into a single L1 pack!
- Packs never demote from L1 back to L0, keeping state small inside Restate while scaling arbitrarily in object storage.
- If an L1 upload fails (e.g., transient S3 outage), the SQL commit **still succeeds** into Restate's tail and applies exponential checkpoint retry backoff (`1, 2, 4, ..., 64` flushes) stored per namespace in `PageCache`.

### Compaction

Over time, overwriting pages leaves dead bytes inside older packs. During a checkpoint, the engine compacts same-tier packs whose live ratio drops below **50%** (`live × 2 < stored_bytes`), picking the sparsest packs first up to **`MAX_MOVED_BYTES = 64 MiB`** per checkpoint (always at least 1 pack), coalescing ranged reads within `RUN_GAP = 64 KiB` up to `MAX_RUN = 8 MiB` at up to `32` concurrent reads.

### Two-checkpoint retention and zero-LIST L1 garbage collection

`v22/head` always retains **two checkpoints**: `checkpoint` (current) and `previous`, plus all tail entries from `previous.version + 1` onward.

That two-checkpoint window gives concurrent read-only **views** a lock-free grace period: a view pinned to `previous` (or any tail entry between `previous` and `checkpoint`) can read peacefully while a writer produces its next checkpoint without taking a single lock! Only after **two** further checkpoints complete can garbage collection sweep packs older than `previous.version` that are unreferenced by either manifest.

Crucially, `collect_garbage` avoids unnecessary S3 `LIST` API costs: it lists L1 **only** when `checkpoint` or `previous` lives in L1, **or** when an in-memory `l1_gc_pending` flag indicates a checkpoint just dropped the last reference to an L1 pack (for example, after a large DB shrank back below `l0_bytes`). Plain L0 checkpoints on small databases issue **zero** S3 `LIST` requests.

## Process-local `PageCache` (`foyer`), namespace isolation, and fencing

### Hybrid RAM + disk caching with `foyer`

Every worker process shares a single **`PageCache`** powered by `foyer::HybridCache`:

- **Defaults in `@restatedev/sessions`:** **`256 MiB` RAM** (8 shards, `RESTATE_SQL_CACHE_MEMORY`) + **`1 GiB` local disk** (`RESTATE_SQL_CACHE_DISK`, `16 MiB` disk blocks, `32 MiB` write buffer, unlinked temp file unless `RESTATE_SQL_CACHE_FILE` is set).
- **Zero stale-data risk:** Only immutable objects (manifests, nonced tail entries, L0 packs, and L1 pack ranges ≤ `1 MiB` cached on both reads and checkpoint writes) enter the cache. `v22/head` is _never_ cached in `foyer` — it is always verified against Restate's preloaded head.
- **In-flight deduplication & tail memoization:** `Snapshot::fetching` deduplicates concurrent fetches of the same frame within a snapshot, while `FileState` memoizes up to **`1024` folded 4 KiB pages (4 MiB)** and `Snapshot` keeps up to **`256` decoded frames**.

### Injective namespace encoding

To guarantee two keys can never collide or interfere in object-store garbage collection (even if a key contains `/`, uppercase characters, or exceeds 128 bytes), `ObjectStoreL1` maps every namespace (`<service>/<key>[/<namedDb>]`) through an injective encoder `segment(ns)`:

- Preserves `[a-z0-9-]`, hex-escapes every other byte as `_xx`, maps empty to `_empty`, and hashes escaped segments longer than `MAX_SEGMENT` (`128` bytes) into `<up-to-48-char prefix>_h<sha256>`.
- Inside `PageCache`, every cache key includes the `Owner`'s random per-process `u64` ID.

### Lock-free view consistency and writer fencing

- **Cross-process fencing:** Restate enforces exclusive single-writer execution per key in KV, and L1 packs use random 64-bit nonces so a slow zombie writer uploading an orphan pack can never corrupt a newer writer's manifest or head.
- **In-process fencing (`NamespaceCache`):** Tracks each namespace's last committed `(version, head)` and an `unsettled` set for any flush whose outcome was aborted/unknown (such as a cancelled attempt). If a stale open overlaps a newer commit, it is refused _before_ uploading a checkpoint or mutating backoff; if a previous flush was unsettled, the next open performs a settle `sync()` first so it never builds on an ambiguous tail.

Next, see how the embedded Turso SQLite engine executes queries, zeroes B-tree gaps, parks warm connections, and shares compiled query plans in [Embedded SQL execution and caching](sql-engine.md).

[Native storage & cache guide](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/native/README.md) · [Native addon entry (`node.rs`)](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/native/src/node.rs)
