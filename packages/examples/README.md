# Examples

Each one is a file you run with Node (24 or later), from here, after
`pnpm install && pnpm build` at the repository's root (see
[Run an example](#run-an-example)). New to it all? Begin with
[the tutorial](../template/README.md), one concept per file.

| File                                 | What                                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------------- |
| [`notes.ts`](basic/notes.ts)         | SQL in a session object, with `ctx.db`                                                            |
| [`orders.ts`](basic/orders.ts)       | Orders with spans, calls and a send: the program of the README's pictures of Restate's UI         |
| [`pi.ts`](basic/pi.ts)               | pi-durable on a session object, with a tool that moves money in another object (`OPENAI_API_KEY`) |
| [`langgraph.ts`](basic/langgraph.ts) | The same on LangGraph, its checkpoints in the key's database (`OPENAI_API_KEY`)                   |
| [`opencode.ts`](basic/opencode.ts)   | The same on OpenCode, embedded, on a database of the key's own (`OPENAI_API_KEY`)                 |

The three framework examples use the framework's own API, with
[`@restatedev/agents`](../agents/README.md) for its storage and for what a
turn needs to survive a crash and to stop. Each has a `chat` handler that
answers a message once per invocation, and a `history` that reads the
framework's own history back: pi's a handler, which gives the user's and the
assistant's messages with their text, and each tool the assistant called
(pi's system prompt and the tools' results are left out); LangGraph's a
view, which gives the same rows (the tools' results are left out), and
does not wait for a running turn; OpenCode's a handler, which gives the
user's and the assistant's messages. The tool moves money through another
session object, `books`, whose view `moves` lists the moves it recorded, one
per transfer however often the turn was retried. A model request or a tool,
the tool's call to the other object included, keeps the attempt alive while
it runs; pi's and LangGraph's tools await that call in `ctx.suspendable`, so
the invocation may suspend on it instead (an OpenCode turn does not
suspend: its whole turn is kept alive). A cancelled invocation stops its turn: the model
request or the tool's call in flight is aborted at once, what the framework
stores as it stops is stored, and the next message is answered with one
model request.

## Run an example

Restate runs from its image, with the explicit recovery protocol's flag on
([getting started](../../docs/getting-started.md#run-it)):

```sh
node basic/notes.ts                                                           # the example, on port 9080
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  -e RESTATE_EXPERIMENTAL_ENABLE_EXPLICIT_RECOVERY_PROTOCOL=true \
  ghcr.io/restatedev/restate:session-objects-protocol
npx @restatedev/restate -y deployments register http://host.docker.internal:9080 # tell Restate where it is
curl localhost:8080/notes/alice/add --json '"Buy milk"'
curl localhost:8080/notes/alice/list
```

Restate in Docker reaches the example at the host's address, as the
container sees it: `host.docker.internal`. Each file's top comment has its
own commands. Without the CLI, register through the admin API:
`curl localhost:9070/deployments --json '{"uri": "http://host.docker.internal:9080"}'`.

To run another example on the same port with the same Restate, stop the
first and register again with `--force`, since the address now serves
other services:
`npx @restatedev/restate -y deployments register --force http://host.docker.internal:9080`.
