# Getting started

This page takes you from an empty directory to a session object that answers requests through Restate. It assumes
Node 24 or later and nothing else.

## Make a project

```sh
mkdir notes && cd notes
npm init -y
npm pkg set type=module
npm install @restatedev/sessions
```

`@restatedev/sessions` ships its native addon as a package per platform: Linux on x64 and arm64 (glibc 2.35 or later)
and macOS on Apple silicon. On another machine, build it from this repository (`pnpm install && pnpm build` at its root)
and run the program from [`packages/examples`](../packages/examples/README.md).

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
  `@restatedev/restate-sdk`.
- Every key of `notes` (`alice`, `bob`, …) has its own SQLite database, `ctx.db`, stored in Restate with the object's
  state.
- `schema` creates each key's tables. Each step runs once per key.
- `add` is a handler: it runs one at a time per key, and it may write.
- `list` is a view: it runs beside the handlers, and only reads.
- `restate.serve` serves the object on port 9080, or on `PORT`.

## Run it

```sh
node notes.ts                                                          # the service, on port 9080
npx @restatedev/restate-server                                         # Restate, in another terminal
npx @restatedev/restate deployments register http://localhost:9080    # tell Restate where the service is
curl localhost:8080/notes/alice/add --json '"Buy milk"'
curl localhost:8080/notes/alice/list                                   # ["Buy milk"]
```

## When something goes wrong

- If the process dies while `add` runs, Restate runs `add` again from its first line, against what the database holds.
  The insert committed before the crash stays, so this `add` can store a note twice. [Retries](sessions/retries.md) shows
  how to make a handler safe to run again.
- A statement the database rejects (SQL with an error) fails the request with a `TerminalError`, which Restate does not retry.
  See [the database](sessions/database.md#errors).
- A Restate older than 1.8 (service protocol below V7) cannot run a session object: the invocation is answered with an
  HTTP 415.

## Next

- [Concepts](concepts.md): the object, the key, the database, handlers, views and attempts.
- [The tutorial](../packages/template/README.md): a wallet built one idea per file.
- [The map](README.md) of these pages.

## Exactly

- [S-4](semantics.md#attempts): a handler is exclusive per key, a view is shared.
- [S-1](semantics.md#attempts): every attempt runs the function from its first line.
- [S-34](semantics.md#how-an-attempt-ends): an SQL error becomes a `TerminalError`.
- [S-38](semantics.md#how-an-attempt-ends): a protocol below V7 is answered 415.
