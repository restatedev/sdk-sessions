# The storage engine

A key's database is SQLite pages, stored in the object's Restate state, and for a large database in an object store.
The storage engine in `restate-sdk-shared-core` lays the pages out over a key/value store of five operations (`get`,
`put`, `delete`, `sync`, `keys`); on Restate that store is the attempt's VM
([the explicit recovery protocol](explicit-recovery.md#from-sql-to-restate)). This page shows the layout, what a
commit and a checkpoint write, and what the page cache keeps. Its design and format notes are in the crate, under
`src/state/docs/`.

## The layout

A database at version `n` is a checkpoint `c` and the tail of commits after it: `state(n) = checkpoint(c) + tail(c+1..n)`.

```mermaid
flowchart TB
    Head["v22/head: the one key that changes"]
    Head -->|"checkpoint"| M2["manifest c2"]
    Head -->|"previous, kept for views"| M1["manifest c1"]
    Head -->|"tail"| Tail["tail entries c2+1 .. n"]
    M2 --> L0["L0 packs, in Restate"]
    M2 --> L1["L1 packs, in the object store"]
    L0 -.-> Cache["the process's page cache: memory and disk"]
    L1 -.-> Cache
```

| Key                               | What                                                                                                |
| --------------------------------- | --------------------------------------------------------------------------------------------------- |
| `v22/head` (`v22/db/<name>/head`) | the version, the current and previous checkpoints, the tail's entries; written by every commit      |
| `v22/tail/<v>-<nonce>/<part>`     | one commit: the pages it changed, each as a zstd diff against its previous image, in parts of 1 MiB |
| `v22/manifest/<v>-<nonce>/<part>` | one checkpoint: its packs and where each page is in them                                            |
| `v22/pack/l0/<v>-<nonce>/<part>`  | a pack kept in Restate                                                                              |
| `<base>/<segment>/l1/<v>-<nonce>` | a pack in the object store                                                                          |

- Every key but the head is written once and never changed: each carries a random nonce, so a cache never holds a
  stale copy, and a writer that lost its key cannot overwrite a newer one's pack.
- A commit writes one tail entry and the head, in one atomic group. A commit is durable once Restate acknowledges it.
- A checkpoint folds the tail into a pack and a manifest, when the tail reaches 128 entries or 1 MiB (less for a small
  database), and starts a new tail.

## Packs

- A pack groups the database's pages in frames of 4 pages, compressed together. A checkpoint that changes a page of a
  frame writes a patch of that page against the frame while the patches stay at most half the frame's size; past that,
  it writes the frame again. Patches are never chained, so a read takes at most one frame and one patch.
- A database of up to 16 pages is read whole when it opens.
- A checkpoint compacts packs of which less than half is live, sparsest first, moving up to 64 MiB a checkpoint.

## The object store

- With `RESTATE_SQL_OBJECT_STORE` set, a checkpoint whose packs in Restate and tail reach `RESTATE_SQL_L0_BYTES` (4 MiB
  by default; 0 for all) moves them into one pack in the store. Packs never move back.
- A checkpoint the store fails leaves the commit in the tail, and the next is tried at longer intervals, up to one
  flush in 64.
- A namespace (`<service>/<key>`, and a database's name) becomes one directory of the store: letters `a-z`, digits and
  `-` as they are, every other byte escaped, and a name longer than 128 bytes shortened with its SHA-256. No key's
  directory is inside another's.

## Two checkpoints, and garbage

- The head keeps two checkpoints, the current and the previous, and the tail since the previous. A view reads a
  snapshot within that window without a lock; once the handlers made two more checkpoints, its snapshot is gone
  ([views](../sessions/views.md)).
- After a checkpoint, packs neither manifest names are deleted. The store is listed only when a checkpoint is in it,
  or a checkpoint just stopped naming one of its packs.

## The page cache

- One per process, in memory (`RESTATE_SQL_CACHE_MEMORY`, 256 MiB) and in a disk file (`RESTATE_SQL_CACHE_DISK`,
  1 GiB). It keeps only what never changes: manifests, tail entries, packs and ranges of the store's packs. The head is
  always the one Restate sent.
- Its keys include a random id per database, so one process can serve several Restate clusters.
- The same memory bounds what the process keeps of each database between attempts: its last commit, and the engine
  parked at it ([the SQL engine](sql-engine.md#what-the-process-keeps)). A state that another commit overtook since it
  opened is refused rather than overwrite it, and after a commit whose outcome is unknown the next open syncs with
  Restate first.

Next: [the SQL engine](sql-engine.md).
