# Operating sessions and agents

Running `@restatedev/sessions` in production means configuring three layers cleanly: the **Node HTTP/2 server** (or outbound `connect` tunnel), the **Restate runtime** (explicit recovery + timeouts), and the **native storage tier** (process-local `foyer` cache + optional L1 object store).

## Serving models: `serve`, `connect`, and custom `endpoint`

All session objects require a **bidirectional HTTP/2 stream** (request/response serverless modes like AWS Lambda are rejected at discovery time with an error). You have three ways to expose your services:

### 1. Standard HTTP/2 server (`restate.serve`)

```ts
import * as restate from '@restatedev/sessions';

// Listens on Number(process.env.PORT ?? 9080)
// Honors RESTATE_SERVE_ONLY="orders,stock" to split one codebase across deployments
await restate.serve(orders, stock, assistant);
```

### 2. Custom `restate.endpoint()` (TLS, request signing, custom ports, default options)

```ts
import * as restate from '@restatedev/sessions';

const endpoint = restate
  .endpoint()
  .defaultServiceOptions({ inactivityTimeout: { minutes: 2 } })
  // Verify Restate request identity signatures using the native Rust verifier
  .withIdentityV1(process.env.RESTATE_IDENTITY_KEY!);

for (const svc of restate.served([orders, stock, assistant], process.env.RESTATE_SERVE_ONLY)) {
  endpoint.bind(svc);
}

await endpoint.listen(Number(process.env.PORT ?? 9081));
```

Always pass your service array through `restate.served(...)` — it deduplicates by name, refuses accidental `remote` handles, and honors `RESTATE_SERVE_ONLY`.

### 3. Outbound tunnel (`restate.connect`)

When workers sit behind a NAT or firewall and cannot accept inbound HTTP/2 connections from Restate, use `restate.connect` with `RESTATE_CONNECT_KEY`:

```ts
const conn = restate.connect({
  url: process.env.RESTATE_ADMIN_URL!,
  name: 'agents-worker',
  services: [assistant],
});
await conn.ready;
```

## Request verification, discovery, and graceful shutdown (`SIGTERM`)

The SDK patches `NodeEndpoint` once per process to handle explicit recovery cleanly:

- **Manifest v6 discovery:** `GET /discover` advertises `protocolFamily: EXPLICIT_RECOVERY` (`minVersion: 1, maxVersion: 1`). If you see **HTTP 415** on invocations or discovery failures, verify your Restate server supports explicit recovery: run the image `ghcr.io/restatedev/restate:1.8.2-sessions`.
- **Request identity signing (`HTTP 401`):** When `withIdentityV1(...)` keys are configured on the endpoint, every request signature is verified inside the native Rust addon (`Identity` / `verify_identity`) before dispatch; invalid signatures return `401` without quoting sensitive headers.
- **Zero-error rolling deploys (`SIGTERM` → `goAway`):** On `SIGTERM`, the endpoint immediately marks itself draining (answering new invocations with **HTTP 503** so Restate routes them to healthy pods) and invokes `goAway()`, which sends an unasked `ShutdownMessage` for every live attempt and closes its stream. Restate seamlessly restarts those invocations on another worker **without incrementing their retry counter or logging failures**!

## Configuring storage: `PageCache` and L1 Object Store

Small keys live entirely inside Restate's object state (`L0`). Once a key's compressed packs plus tail exceed `RESTATE_SQL_L0_BYTES` (default **4 MiB**), the storage engine promotes its checkpoint packs to your configured object store (`L1`), while keeping hot immutable pages in a process-local hybrid RAM + disk cache (`foyer`).

```sh
# Production worker configuration with S3 L1 tier + tuned local hybrid cache
export RESTATE_SQL_OBJECT_STORE="s3://my-restate-sql-bucket/prod-cluster-a"
export RESTATE_SQL_L0_BYTES="4MiB"        # Promote keys >= 4 MiB to S3 (set 0 to offload all checkpoints)
export RESTATE_SQL_CACHE_MEMORY="512MiB"  # In-memory page cache + warm SQL engine budget
export RESTATE_SQL_CACHE_DISK="4GiB"      # Local NVMe spillover file (unlinked temp file by default)
export RESTATE_SQL_CACHE_FILE="/var/cache/restate-sql/cache.bin"
```

### Critical L1 operational rules

1. **Every Restate cluster MUST have its own object-store prefix.** Never point staging and production (or two separate Restate clusters) at the same `RESTATE_SQL_OBJECT_STORE` bucket/prefix — keys with identical service names and object keys map to the same encoded path segment (`<prefix>/<escaped-ns>/l1/...`) and their garbage collectors will collide!
2. **All workers serving the same deployment MUST share the same `RESTATE_SQL_OBJECT_STORE` URL and credentials** (`AWS_*`, `GOOGLE_*`, `AZURE_*`), since any attempt can migrate to any worker pod.
3. **Graceful degradation during object-store outages:** If an S3/GCS upload fails during a checkpoint, the SQL flush **still succeeds** into Restate's tail and applies exponential checkpoint backoff (`1, 2, 4, ..., 64` flushes) until the object store recovers.
4. **Watch startup logs for invalid env vars:** Malformed `RESTATE_SQL_CACHE_*`, `RESTATE_SQL_L0_BYTES`, or `RESTATE_SQL_OBJECT_STORE` values do not crash process boot — instead, they fail every database open with an `io::Error` (retried by Restate and logged as warnings). Always validate worker config in staging or a smoke test.

## Observability: reading Restate's UI and diagnosing issues

In Restate's Admin UI (`http://localhost:9070`), every invocation shows:

- **Attempts tab:** Every attempt (`attempt = 1, 2, ...`), why it ended (shutdown, retryable error with stack trace, suspension, cancellation), and retry backoff intervals.
- **Waterfall tab:** Timeline of every Restate `Call`, `Send`, `AtomicGroup` (`commit`), `ReadSignal`, and every custom `ctx.span` or agent `model` / `tool` / `node` span.

### Production troubleshooting checklist

| Symptom                                                                                        | Most likely cause                                                                                                                                                  | Fix                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Invocation fails with **HTTP 415** or fails registration                                       | Restate server lacks explicit recovery, or mixed `@restatedev/restate-sdk` copies                                                                                  | Run `ghcr.io/restatedev/restate:1.8.2-sessions` and import exclusively from `@restatedev/sessions`.                                                                           |
| Handler restarts every 60 s (or every server inactivity timeout) with `UNKEPT` warning in logs | Slow local work (`fetch`, CPU loop, LLM call) running outside `ctx.working` / `ctx.stoppable`, OR server inactivity timeout shortened without shortening heartbeat | Wrap local work in `ctx.working` / `ctx.stoppable`. If server `RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT` was lowered, set `RESTATE_SESSIONS_HEARTBEAT` to `< timeout / 2`. |
| View occasionally retries with `"... is gone"`                                                 | Writer produced ≥ 2 checkpoints while a long view held an old snapshot                                                                                             | Keep views short; avoid long RPCs inside views that also read SQL.                                                                                                            |
| High commit latency per handler                                                                | Dozens of standalone `ctx.db.execute` calls instead of one `ctx.db.transaction`                                                                                    | Batch related writes into a single `ctx.db.transaction` (one atomic group round trip instead of N).                                                                           |
| `SqlError: database or disk is full`                                                           | Key's SQLite database reached the **10 GiB** hard limit (common with unbounded LangGraph checkpoints)                                                              | Implement thread/row retention (`deleteThread`, `DELETE` + `VACUUM` / archiving).                                                                                             |
| `Error: ...` on `restate.endpoint()` startup                                                   | Forbidden options (`state`, `enableLazyState`, `onJournalMismatchErrors`, or `journalValueCodecProvider`) set on a session object or endpoint                      | Remove classic replay-only options from session objects.                                                                                                                      |

## Tuning performance

- **Group writes into transactions:** Every standalone `ctx.db.execute` waits for a Restate round trip; batching 20 inserts into one `ctx.db.transaction` cuts latency by ~20× and creates only one tail entry.
- **Size `RESTATE_SQL_CACHE_MEMORY` for your working set:** That budget covers not only immutable pages, but also kept `NamespaceCache` owners and parked **`WarmEngine`** instances (each parked warm engine weighs `4 MiB + 16 × schema_bytes` and avoids re-parsing SQLite schemas across invocations).
- **Avoid redundant `PRAGMA` / `TEMP` statements in hot handlers:** Any session that executes `PRAGMA`, `ATTACH`, `DETACH`, or `TEMP` is marked non-reusable and cannot park as a `WarmEngine` when the attempt ends.

See [Configuration and limits](../../reference/configuration.md) for the complete table of environment variables and hard limits, and next learn how to build fast deterministic tests in [Testing sessions and turns](testing.md).

[Explicit recovery design](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/docs/explicit-recovery.md) · [Native addon & cache](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/native/README.md) · [Upstream operations](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/sessions/operations.md)
