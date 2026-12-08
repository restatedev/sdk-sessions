# Operating sessions and agents

The pinned SDK uses Node 24 or later, the matching platform addon, and Restate's explicit recovery protocol. Run the protocol image from the [quickstart](../start/first-session.md), or check with your Restate operator that their deployment enables it.

## Serve through the matching SDK

Import from `@restatedev/sessions` so its session definitions and endpoint use the same SDK copy. `restate.serve(notes, assistant)` listens on `PORT` or 9080. `RESTATE_SERVE_ONLY` selects which definitions to expose from one program. A session invocation needs a bidirectional stream.

If registration fails or a request returns HTTP 415, verify explicit recovery support and the runtime flag. A standard endpoint that lacks the protocol cannot run a session handler. `connect` is available for servers that support deployments that connect out. [Operations reference](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/sessions/operations.md) · [Serving code](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/sessions/src/serve.ts).

## Read the invocation and its attempts

One invocation can have many attempts. In Restate's invocation view, inspect starts, shutdowns, failures, and retry delays. Spans let you distinguish model requests and tool work from time spent in Restate calls or commits. A tool's built-in telemetry span and its RPC can appear beside each other. Use `ctx.span` to nest work you instrument yourself.

When a handler restarts at each inactivity timeout, check whether it holds uncaptured local work that needs `ctx.working` or `ctx.stoppable`. A suspended invocation waiting for a real Restate result has different lifecycle behavior. [Long work](../sessions/long-work.md) gives the diagnostic distinction.

## Know where the SQL data lives

Restate stores each key's database head and pages in object state. The addon uses a process-local page cache to avoid fetching pages again. A process replacement can reopen state without that cache. Storage can move checkpoint packs into a configured object store. With that option, the serving processes need the same object-store path and credentials, and each Restate cluster needs its own prefix.

Each database commit waits for the server to acknowledge it. Group related SQL statements to avoid extra commit round trips. Large histories, checkpoints, and view reads still incur work and storage even when the agent sends only a short prompt.

[Runtime and storage design](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/sessions/docs/explicit-recovery.md) · [Native addon and cache](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/sessions/native/README.md) · [Upstream operations](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/sessions/operations.md).
