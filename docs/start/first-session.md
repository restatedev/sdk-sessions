# Your first session object

This page takes you from an empty directory to a session object that answers requests through Restate. It assumes
Node 24 or later and Docker (for Restate).

## Make a project

```sh
mkdir notes && cd notes
npm init -y
npm pkg set type=module
npm install @restatedev/sessions
```

The package comes with its native addon, built for Linux on x64 and on arm64 (both glibc 2.35 or later) and for macOS
on arm64. On another machine, run the program from [`packages/examples`](../../packages/examples/README.md) instead, in a
checkout of this repository, after `pnpm install && pnpm build`.

## Write a session object

Save this as `notes.ts`. Node 24 runs TypeScript files as they are.

<!-- from: packages/examples/docs/getting-started.ts#program -->

```ts
import * as restate from '@restatedev/sessions';

const notes = restate.sessionObject({
  name: 'notes',
  schema: ['CREATE TABLE notes (text TEXT NOT NULL)'],
  handlers: {
    add: async (ctx, text: string) => {
      await ctx.db.execute('INSERT INTO notes (text) VALUES (?)', [text]);
    },
  },
  views: {
    list: async (ctx) => {
      const rows = await ctx.db.query<{ text: string }>('SELECT text FROM notes ORDER BY rowid');
      return rows.map((row) => row.text);
    },
  },
});

await restate.serve(notes);
```

- `@restatedev/sessions` is the Restate TypeScript SDK (1.18.2) plus `sessionObject`: import it in place of
  `@restatedev/restate-sdk`. It also serves the session objects' handlers on the explicit recovery protocol.
- Every key of `notes` (`alice`, `bob`, …) has its own SQLite database, `ctx.db`, stored in Restate with the object's
  state.
- `schema` creates each key's tables. Each step runs once per key, before the handler's first statement.
- `add` is a handler: it runs one at a time per key, and it may write.
- `list` is a view: it runs beside the handlers, and only reads.
- `restate.serve` serves the object on port 9080, or on `PORT`.

## Run it

Start the service:

```sh
node notes.ts                                   # the service, on port 9080
```

In another terminal, start Restate. Session objects run on Restate's explicit recovery protocol, which no released
Restate serves yet: run the runtime's session objects image, `ghcr.io/restatedev/restate:1.8.2-sessions`.

```sh
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  ghcr.io/restatedev/restate:1.8.2-sessions
```

Port 8080 is Restate's ingress, where requests go. Port 9070 is its admin API and its UI, <http://localhost:9070>,
which shows each invocation, its attempts and its spans. `--add-host` lets Restate, in Docker, reach the service on
your machine at `host.docker.internal`.

In a third terminal, tell Restate where the service is, then call it:

```sh
npx @restatedev/restate -y deployments register http://host.docker.internal:9080
curl localhost:8080/notes/alice/add --json '"Buy milk"'
curl localhost:8080/notes/alice/add --json '"Call the dentist"'
curl localhost:8080/notes/alice/list           # ["Buy milk","Call the dentist"]
curl localhost:8080/notes/bob/list             # []: bob's database is not alice's
```

`bob` was never written: the view applies the schema in its own session, which stores nothing, and reads empty
tables.

Without the CLI, register through Restate's admin API:
`curl localhost:9070/deployments --json '{"uri": "http://host.docker.internal:9080"}'`. Restate keeps its data in the
container: a new container starts empty.

## What happened

```mermaid
sequenceDiagram
    participant C as curl
    participant R as Restate
    participant P as notes.ts
    C->>R: notes/alice/add "Buy milk"
    R->>P: attempt 1, with alice's database head
    P->>R: commit: the schema's tables (the key's first invocation)
    P->>R: commit: INSERT
    P-->>R: result
    R-->>C: result
```

- Restate queued the request on the key `notes/alice` and started an attempt on the process, sending the head of
  alice's database with it.
- The handler's database opened at that head. Finding no tables, it applied the schema and committed it.
- The `INSERT` committed on its own: its changed pages and a new head, in one write that Restate acknowledged.

[The storage engine](../architecture/storage-engine.md) shows how the pages are kept.

## When something goes wrong

- If the process dies while `add` runs, Restate runs `add` again from its first line, against what the database holds.
  The insert committed before the crash stays, so this `add` can store a note twice. [Retries](../sessions/retries.md)
  shows how to make a handler safe to run again.
- A statement the database rejects (SQL with an error) fails the request with a `TerminalError`, which Restate does not
  retry. See [the database](../sessions/database.md#errors).
- A Restate without the explicit recovery protocol (any release so far) cannot run a session object: registering the
  service fails with "the Restate server is too old", and an invocation of another protocol is answered with an HTTP 415.

## Next

- [Your first agent turn](first-agent.md): an assistant on pi, in a session object.
- [The tutorial](../../packages/template/README.md): a wallet built one idea per file.

## Exactly

- [S-4](../semantics.md#attempts): a handler is exclusive per key, a view is shared.
- [S-1](../semantics.md#attempts): every attempt runs the function from its first line.
- [S-5](../semantics.md#attempts), [S-7](../semantics.md#attempts): a view's schema steps are never stored; an
  exclusive attempt opens the database as it starts.
- [S-34](../semantics.md#how-an-attempt-ends): an SQL error becomes a `TerminalError`.
- [S-38](../semantics.md#how-an-attempt-ends): another protocol is answered 415.
- [A-12](../semantics.md#restate): the head sent with the invocation's start.
