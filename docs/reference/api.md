# API map

Complete index of public and internal exports for **`@restatedev/sessions@0.14.1`** and **`@restatedev/agents@0.14.1`**.

## `@restatedev/sessions`

Re-exports `@restatedev/restate-sdk` (including `service`, `object`, `workflow`, `endpoint`, `serde`, `TerminalError`, `CancelledError`), overriding `serve`, `connect`, `Client`, `SendClient`, and `Target`, and adding the session object API below.

### Defining and serving session objects

| Export                     | Signature / Shape                                                                          | Purpose                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `sessionObject(def)`       | `{ name, schema?: readonly Step[], handlers?, views?, description?, metadata?, options? }` | Define a keyed session object backed by per-key SQLite state and `EXPLICIT_RECOVERY`.                 |
| `Step`                     | `string \| ((tx: DatabaseWriter) => Promise<void>)`                                        | Append-only SQL DDL statement or async data migration step.                                           |
| `serve(...services)`       | `Promise<number>`                                                                          | Serve definitions on `PORT` (default `9080`), filtering via `RESTATE_SERVE_ONLY`.                     |
| `connect(options)`         | `{ url, name, services, ... }`                                                             | Connect out to a Restate server via `RESTATE_CONNECT_KEY`, filtering via `RESTATE_SERVE_ONLY`.        |
| `served(services, names?)` | `Service[]`                                                                                | Validate (no `remote` handles), deduplicate, and filter services for custom `restate.endpoint()`.     |
| `remote`                   | `remote.service<T>(name)`, `remote.object<T>(name)`, `remote.workflow<T>(name)`            | Lightweight type-safe handle for calling services in another deployment without importing their code. |

### `SessionContext` (exclusive handlers) & `ViewContext` (concurrent views)

| Member                               | Handler              | View | Signature / Behavior                                                                                                                                          |
| ------------------------------------ | -------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.key`                            | Yes                  | Yes  | `readonly string` — the object key.                                                                                                                           |
| `ctx.request`                        | Yes                  | Yes  | `restate.Request & { readonly attempt: number }` — stable `id`, 1-based `attempt`, `attemptCompletedSignal`, headers.                                         |
| `ctx.db.query<T>(sql, params?)`      | Yes                  | Yes  | `Promise<T[]>` — array of named row objects (duplicate column names fail with `SqlError`).                                                                    |
| `ctx.db.get<T>(sql, params?)`        | Yes                  | Yes  | `Promise<T \| undefined>` — first row or `undefined`.                                                                                                         |
| `ctx.db.values(sql, params?)`        | Yes                  | Yes  | `Promise<SqlValue[][]>` — positional row arrays.                                                                                                              |
| `ctx.db.execute(sql, params?)`       | Yes                  | No   | `Promise<void>` — standalone autocommitting statement.                                                                                                        |
| `ctx.db.transaction<T>(body)`        | Yes                  | No   | `Promise<T>` — atomic SQL transaction receiving `tx: Transaction` (adds `tx.send`).                                                                           |
| `ctx.rpc(...)`                       | Yes                  | Yes  | Typed `ctx.rpc(def, [key,] opts?).method(in)` or literal `ctx.rpc({ service, key?, handler, input?, idempotencyKey?, headers?, inputSerde?, outputSerde? })`. |
| `ctx.send(...)`                      | Yes                  | No   | Immediate one-way send (`SendOptions` adds `delay?: Duration \| number`).                                                                                     |
| `tx.send(...)`                       | Inside `transaction` | No   | Atomic outbox send committed in the same `AtomicGroup` as the transaction's SQL writes.                                                                       |
| `ctx.cancel(invocationId)`           | Yes                  | Yes  | `void` — request cancellation of an invocation by ID (malformed ID throws `TerminalError` 400).                                                               |
| `ctx.working(fn)`                    | Yes                  | No   | `<T>(fn: () => T \| Promise<T>) => Promise<T>` — keep attempt alive via heartbeats.                                                                           |
| `ctx.stoppable(fn)`                  | Yes                  | No   | `<T>(fn: (signal: AbortSignal) => T \| Promise<T>) => Promise<T>` — keep alive + abort signal on cancel/end.                                                  |
| `ctx.suspendable(fn)`                | Yes                  | No   | `<T>(fn: () => T \| Promise<T>) => Promise<T>` — pause enclosing unpinned keep-alive scopes so Restate can suspend.                                           |
| `ctx.span(name, fn)`                 | Yes                  | No   | `<T>(name: string, fn: () => Promise<T>) => Promise<T>` — nest calls, sends, commits, and child spans under a named UI span.                                  |
| `ctx.invocation.storage`             | Yes                  | No   | `{ get<T>(k), set(k, v), clear(k), keys() }` — invocation-private JSON KV store.                                                                              |
| `ctx.invocation.signal<T>(name)`     | Yes                  | No   | `{ readAt(index: number): Promise<T> }` — stateless 0-based indexed signal receiver.                                                                          |
| `ctx.invocation(id).signal<T>(name)` | Yes                  | No   | `{ resolve(payload?: T): Promise<void>, reject(reason: string \| TerminalError): Promise<void> }`.                                                            |

### Selected `@restatedev/sessions/internal` exports (tests & integrations)

| Export                                                             | Purpose                                                                                      |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `database(ctx.db, name)`                                           | Open a separate named SQLite database (`v22/db/<name>/...`) beside `ctx.db` on the same key. |
| `invoke(def, handler, host, input?)`                               | Execute a handler or view attempt in-process without a Restate server (unit tests).          |
| `Stop`, `AttemptHost`, `Store`, `AttemptDriver`, `AttemptShutDown` | Harness primitives for testing retry, cancellation, and view snapshot semantics.             |
| `Schema`, `ensureSchemas`, `openScope`, `locateScopes`, `HEAD_KEY` | Low-level schema and scope hooks used by framework adapters.                                 |

---

## `@restatedev/agents`

### `@restatedev/agents/pi`

| Export            | Signature                                                                                            | Purpose                                                               |
| ----------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `ask`             | `(ctx, options: PiOptions, message: string, askOptions?: { requestId?: string }) => Promise<string>` | Run or resume a durable pi turn inside `ctx.stoppable`.               |
| `messages`        | `(ctx, options: PiOptions) => Promise<readonly Message[]>`                                           | Read native pi root messages (exclusive handler only).                |
| `openStorage`     | `(db: Database, prefix = 'restate_pi_') => Promise<SqliteStorage>`                                   | Open pi's SQLite storage directly (e.g., to call `root.configure`).   |
| `SqlDatabase`     | `class SqlDatabase implements SqliteDatabase`                                                        | Adapter bridging `restate.Database` to pi-durable's `SqliteDatabase`. |
| `spans`           | `(ctx: SessionContext, signal?: AbortSignal) => TelemetryContext`                                    | Telemetry bridge emitting `model <p>/<m>` and `tool <name>` spans.    |
| `PiOptions<Tool>` | `Omit<HarnessOptions<Tool>, 'registry' \| 'readOnly'> & { tools?, agent?, context? }`                | Configuration object for `ask` and `messages`.                        |

### `@restatedev/agents/langgraph`

| Export               | Signature                                                                                           | Purpose                                                                                             |
| -------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `SqlCheckpointSaver` | `new SqlCheckpointSaver(db?: Database \| DatabaseReader, serde?)`                                   | LangGraph checkpointer (`getTuple`, `list`, `put`, `putWrites`, `deleteThread`) backed by `ctx.db`. |
| `ask`                | `(ctx, app, message: string, options?: { requestId?: string; thread?: string }) => Promise<string>` | Run or resume a compiled LangGraph app inside `ctx.stoppable`.                                      |
| `messages`           | `(db: Database \| DatabaseReader, thread = 'main') => Promise<BaseMessage[]>`                       | Read latest checkpoint's `messages` channel (safe in **both handlers and views**).                  |
| `runConfig`          | `(ctx, options?: { thread?: string; signal?: AbortSignal }) => RunnableConfig`                      | Build a `durability: 'sync'` config carrying `ctx`, `thread_id`, `signal`, and `SpanHandler`.       |
| `sessionContext`     | `(config?) => SessionContext`                                                                       | Retrieve `ctx` inside tools/nodes; throws immediately if `config.signal?.aborted`.                  |

### `@restatedev/agents/opencode`

| Export            | Signature                                                                                                  | Purpose                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `ask`             | `(ctx, options: OpenCodeOptions, message: string, askOptions?: { requestId?: string }) => Promise<string>` | Boot embedded OpenCode on `database(ctx.db, 'opencode')`, sweep, prompt `ses_main`, return answer. |
| `messages`        | `(ctx, options?: OpenCodeOptions) => Promise<OpenCodeMessage[]>`                                           | Read ascending `SessionMessage.Info[]` from `ses_main` without sweeping (exclusive handler only).  |
| `OpenCodeOptions` | `{ config?, model?, agent?, plugins?: Plugin[] \| ((ctx) => Plugin[]), fetch? }`                           | Inline OpenCode config, model/agent selection, per-ctx plugins, and custom HTTP `fetch`.           |
| `OpenCodeMessage` | `type OpenCodeMessage = SessionMessage.Info`                                                               | Native OpenCode session message record.                                                            |

[Sessions public exports](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/src/index.ts) · [Sessions internal exports](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/src/internal.ts) · [Agents package exports](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/agents/package.json)
