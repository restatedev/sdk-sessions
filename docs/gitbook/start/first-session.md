# Your first session object

Let's build, run, and call a complete session object from scratch. The `notes` service below gives every user key its own SQLite table, records each note idempotently by invocation ID, and exposes a concurrent read-only view.

## 1. Write the session object

Create a file named `notes.ts`:

```ts
import * as restate from '@restatedev/sessions';

const notes = restate.sessionObject({
  name: 'notes',
  schema: ['CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT NOT NULL)'],
  handlers: {
    add: async (ctx, text: string) => {
      await ctx.db.execute('INSERT OR IGNORE INTO notes (id, text) VALUES (?, ?)', [ctx.request.id, text]);
    },
  },
  views: {
    list: (ctx) => ctx.db.query<{ text: string }>('SELECT text FROM notes ORDER BY rowid'),
  },
});

await restate.serve(notes);
```

Download the complete runnable file: [notes.ts](../examples/notes.ts).

Notice four details packed into those 16 lines:

- **Single-SDK import:** Always import from `@restatedev/sessions` (not `@restatedev/restate-sdk` directly). It re-exports the core Restate SDK alongside `sessionObject` and patches the HTTP/2 endpoint so session objects negotiate the Explicit Recovery Protocol.
- **Declarative per-key `schema`:** The first exclusive handler that touches a key automatically runs any unapplied schema steps and commits them before your handler body executes. You never write `CREATE TABLE IF NOT EXISTS` inside handlers.
- **Retry-safe write:** Keying the `INSERT OR IGNORE` on `ctx.request.id` makes `add` safe if the process crashes after the commit succeeds but before Restate receives the response. Attempt 2 runs line 1 again, hits the existing primary key, and completes cleanly without creating a duplicate note.
- **Concurrent `views`:** `list` runs as a shared (read-only) handler. It can query committed notes even while `add` is running or suspended on the same key.

## 2. Install and start the Node service

Node 24 executes TypeScript natively without a transpiler or bundler. In a fresh directory:

```sh
npm init -y
npm pkg set type=module
npm install @restatedev/sessions@0.14.1
node notes.ts
```

`restate.serve(notes)` listens on `PORT` (default `9080`) over HTTP/2.

> **Native binary platforms:** `@restatedev/sessions` bundles prebuilt native Rust addons for macOS `arm64`, Linux `x64` (`glibc >= 2.35`), and Linux `arm64` (`glibc >= 2.35`). On other platforms, build from source using the instructions in [Version and sources](../reference/sources.md#use-the-pinned-source).

## 3. Start Restate with explicit recovery

In a second terminal, start the Restate server image that serves explicit recovery:

```sh
docker run --rm -p 8080:8080 -p 9070:9070 \
  --add-host=host.docker.internal:host-gateway \
  ghcr.io/restatedev/restate:1.8.2-sessions
```

- Port `8080` is Restate's **ingress** (where your application clients send requests).
- Port `9070` is Restate's **admin API** and **UI** (`http://localhost:9070`), where you register deployments and inspect invocations, attempts, and spans.
- `--add-host=host.docker.internal:host-gateway` lets Restate inside Docker reach your local Node process on port `9080`.

## 4. Register and invoke the service

In a third terminal, register the deployment and send requests to two different keys (`alice` and `bob`):

```sh
npx @restatedev/restate -y deployments register http://host.docker.internal:9080

curl -sS localhost:8080/notes/alice/add --json '"Buy milk"'
curl -sS localhost:8080/notes/alice/add --json '"Call dentist"'
curl -sS localhost:8080/notes/alice/list
# [{"text":"Buy milk"},{"text":"Call dentist"}]

curl -sS localhost:8080/notes/bob/list
# []
```

Look closely at that last call: `notes/bob/list` returned `[]` even though no writer ever initialized Bob's key! When a view opens a key whose schema has never been persisted, the SDK applies the `schema` steps inside the view's local in-memory read session and discards them when the view finishes — so views work uniformly on empty and populated keys alike.

## 5. What happened under the hood

When `POST /notes/alice/add` arrived:

1. Restate queued the invocation on key `notes/alice` and opened a bidirectional HTTP/2 stream to Node with `Content-Type: application/vnd.restate.invocation.explicitrecovery.v1`, preloading `v22/head` in the `StartMessage`.
2. The native addon opened an embedded SQLite engine (Turso) over Restate's KV state, saw `v22/head` was absent, applied `schema[0]` (`CREATE TABLE notes ...`), and committed the new schema pages + head in one Restate atomic group.
3. Your `add` handler ran `INSERT OR IGNORE`, which checkpointed the dirty 4 KiB page from the in-RAM WAL, zstd-compressed it into a tail entry, and committed it atomically with the updated `v22/head`.
4. The handler returned; the native addon parked the warm SQL engine in the process-local page cache so the next request for `alice` skips schema re-parsing.

Next, let's put an AI agent inside a session object in [Your first agent turn](../../start/first-agent.md).

[Upstream quickstart](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/getting-started.md) · [Session object definition](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/src/object.ts)
