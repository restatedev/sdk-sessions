# API map

The exports of `@restatedev/sessions` and `@restatedev/agents`, with where each is explained. The package
[README](../../packages/sessions/README.md) and the source's comments have each in full.

## `@restatedev/sessions`

Re-exports `@restatedev/restate-sdk` (including `service`, `object`, `workflow`, `endpoint`, `serde`, `TerminalError`, `CancelledError`), overriding `serve`, `connect`, `Client`, `SendClient`, and `Target`, and adding the session object API below.

### Defining and serving session objects

| Export                     | Signature / Shape                                                                          | Purpose                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `sessionObject(def)`       | `{ name, schema?: readonly Step[], handlers?, views?, description?, metadata?, options? }` | A session object: a database per key, handlers and views.                                                           |
| `Step`                     | `string \| ((tx: DatabaseWriter) => Promise<void>)`                                        | A schema step: SQL, or a function of a transaction. Steps are only appended.                                        |
| `serve(...services)`       | `Promise<number>`                                                                          | Serve on `PORT` (9080), honouring `RESTATE_SERVE_ONLY`.                                                             |
| `connect(options)`         | `{ url, name, services, ... }`                                                             | Connect out to Restate (`RESTATE_CONNECT_KEY`), honouring `RESTATE_SERVE_ONLY`.                                     |
| `served(services, names?)` | `Service[]`                                                                                | The services to bind to your own `restate.endpoint()`: each once, no `remote` handle, as `RESTATE_SERVE_ONLY` says. |
| `remote`                   | `remote.service<T>(name)`, `remote.object<T>(name)`, `remote.workflow<T>(name)`            | A typed handle to a service another program serves.                                                                 |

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
| `ctx.send(...)`                      | Yes                  | No   | A one-way send, made at once (`SendOptions` adds `delay?: Duration \| number`).                                                                               |
| `tx.send(...)`                       | Inside `transaction` | No   | A send made with the transaction's commit, never if it rolls back.                                                                                            |
| `ctx.cancel(invocationId)`           | Yes                  | Yes  | `void` — request cancellation of an invocation by ID (malformed ID throws `TerminalError` 400).                                                               |
| `ctx.working(fn)`                    | Yes                  | No   | `<T>(fn: () => T \| Promise<T>) => Promise<T>` — keeps the attempt alive while `fn` runs.                                                                     |
| `ctx.stoppable(fn)`                  | Yes                  | No   | `<T>(fn: (signal: AbortSignal) => T \| Promise<T>) => Promise<T>` — keeps it alive; the signal aborts at a cancellation or the attempt's end.                 |
| `ctx.suspendable(fn)`                | Yes                  | No   | `<T>(fn: () => T \| Promise<T>) => Promise<T>` — pauses the scopes around it, so the invocation can suspend.                                                  |
| `ctx.span(name, fn)`                 | Yes                  | No   | `<T>(name: string, fn: () => Promise<T>) => Promise<T>` — a span in Restate's UI, with what `fn` does under it.                                               |
| `ctx.invocation.storage`             | Yes                  | No   | `{ get<T>(k), set(k, v), clear(k), keys() }` — JSON values of this invocation, kept across its attempts.                                                      |
| `ctx.invocation.signal<T>(name)`     | Yes                  | No   | `{ readAt(index: number): Promise<T> }` — the signal's `index`th value.                                                                                       |
| `ctx.invocation(id).signal<T>(name)` | Yes                  | No   | `{ resolve(payload?: T): Promise<void>, reject(reason: string \| TerminalError): Promise<void> }`.                                                            |

### Selected `@restatedev/sessions/internal` exports (tests & integrations)

| Export                                                             | Purpose                                                                                                         |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `database(ctx.db, name)`                                           | Another database of the key, beside `ctx.db` ([the database](../sessions/database.md#a-database-beside-ctxdb)). |
| `invoke(def, handler, host, input?)`                               | Run one attempt of a handler or view, without Restate ([testing](../applications/testing.md#without-restate)).  |
| `Stop`, `AttemptHost`, `Store`, `AttemptDriver`, `AttemptShutDown` | What a test's attempt is built from.                                                                            |
| `Schema`, `ensureSchemas`, `openScope`, `locateScopes`, `HEAD_KEY` | Schemas and scopes, for the integrations.                                                                       |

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

Sources: [`packages/sessions/src/index.ts`](../../packages/sessions/src/index.ts), [`internal.ts`](../../packages/sessions/src/internal.ts), [`packages/agents/package.json`](../../packages/agents/package.json).
