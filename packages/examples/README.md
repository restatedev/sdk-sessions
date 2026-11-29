# Examples

Each one is a file you run with Node (24 or later), from here, after
`pnpm install && pnpm build` at the repository's root (see
[Run an example](#run-an-example)). New to it all? Begin with
[the tutorial](../template/README.md), one concept per file.

| File                                 | What                                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------------- |
| [`notes.ts`](basic/notes.ts)         | SQL in a virtual object, with `ctx.db`                                                            |
| [`pi.ts`](basic/pi.ts)               | pi-durable on a session object, with a tool that moves money in another object (`OPENAI_API_KEY`) |
| [`langgraph.ts`](basic/langgraph.ts) | The same on LangGraph, its checkpoints in the key's database (`OPENAI_API_KEY`)                   |
| [`opencode.ts`](basic/opencode.ts)   | The same on OpenCode, embedded in the handler, on a database of the key's own (`OPENAI_API_KEY`)  |

The three framework examples use the framework's own API, with
[`@restatedev/ai`](../ai/README.md) for its storage and for what a
turn needs to survive a crash and to stop. Each has a `chat` handler that
answers a message once per invocation, and a `history` view or handler that
reads the framework's own history back. A model request or a tool, the
tool's call to the other object included, keeps the attempt alive while it
runs; in pi and LangGraph the tool awaits that call in `ctx.suspendable`,
so the invocation may suspend on it instead. A cancelled invocation stops
its turn: the model request or the tool's call in flight is aborted at
once, what the framework stores as it stops is stored, and the next message
is answered with one model request.

## Run an example

```sh
node basic/notes.ts                                                           # the example, on port 9080
npx @restatedev/restate-server                                               # Restate, in another terminal
npx @restatedev/restate deployments register http://localhost:9080           # tell Restate where it is
curl localhost:8080/notes/alice/add --json '"Buy milk"'
curl localhost:8080/notes/alice/list
```

Each file's top comment has its own commands. Without the CLI, register
through the admin API:
`curl localhost:9070/deployments --json '{"uri": "http://localhost:9080"}'`.

To run another example on the same port with the same Restate, stop the
first and register again with `--force`, since the address now serves
other services:
`npx @restatedev/restate -y deployments register --force http://localhost:9080`.

With Restate in Docker, the example is at the host's address, as the
container sees it:

```sh
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway ghcr.io/restatedev/restate:1.8.0
npx @restatedev/restate deployments register http://host.docker.internal:9080
```
