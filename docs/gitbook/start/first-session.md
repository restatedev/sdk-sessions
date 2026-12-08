# Your first session object

This example keeps notes per key. The `add` handler records each note under the invocation ID, so a retry after the write finds the same row. The `list` view can run alongside a writer.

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

The complete file is [notes.ts](../examples/notes.ts). In a fresh directory, create an ESM project and install the packages. Node 24 runs these TypeScript files directly.

```sh
npm init -y
npm pkg set type=module
npm install @restatedev/sessions@0.14.0
node notes.ts
```

In a second terminal, start the protocol-enabled Restate server used in the repository's quickstart. A local deployment must support explicit recovery.

```sh
docker run --rm -p 8080:8080 -p 9070:9070 \
  --add-host=host.docker.internal:host-gateway \
  -e RESTATE_EXPERIMENTAL_ENABLE_EXPLICIT_RECOVERY_PROTOCOL=true \
  ghcr.io/restatedev/restate:session-objects-protocol
```

Register the service. In this example Restate runs inside Docker and reaches your Node process through `host.docker.internal`.

```sh
npx @restatedev/restate -y deployments register http://host.docker.internal:9080
curl -sS localhost:8080/notes/alice/add --json '"Buy milk"'
curl -sS localhost:8080/notes/alice/list
curl -sS localhost:8080/notes/bob/list
```

Alice's list contains the note. Bob's is empty. The two paths use the same schema with different state. The [database chapter](../sessions/database.md) explains when schema changes persist and what the read view can observe.

Published native binaries cover macOS arm64 and Linux x64 and arm64 with glibc 2.35 or later. To build the exact source described in the guide, use the [pinned checkout instructions](../reference/sources.md#use-the-pinned-source). [Upstream quickstart](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/getting-started.md) · [Session object definition](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/sessions/src/object.ts).
