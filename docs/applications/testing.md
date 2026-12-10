# Testing

This page shows how to test a session object: its handlers attempt by attempt without a Restate server, and the whole
program against a real Restate. The first is fast and shows what a retry finds; only the second shows keep-alive,
suspension and cancellation as Restate does them.

## Without Restate

Keep the object in a module that does not serve it, so that a test can import it:

<!-- from: packages/examples/docs/testing.ts#object -->

```ts
export const points = restate.sessionObject({
  name: 'points',
  schema: ['CREATE TABLE awards (id TEXT PRIMARY KEY, points INTEGER NOT NULL)'],
  handlers: {
    award: async (ctx, amount: number) => {
      await ctx.db.execute('INSERT OR IGNORE INTO awards (id, points) VALUES (?, ?)', [ctx.request.id, amount]);
      const row = await ctx.db.get<{ total: number }>('SELECT sum(points) AS total FROM awards');
      return row?.total ?? 0;
    },
  },
});
```

`invoke` of `@restatedev/sessions/internal` runs one attempt of a handler or view over a host you give it: the key,
the request, a `Stop` (the attempt's cancellation and keep-alive), the object's state as a `Store`, and what calls,
sends and cancellations do. This host keeps the state in a `Map`:

<!-- from: packages/examples/docs/testing.test.ts#imports -->

```ts
import type * as restate from '@restatedev/sessions';
import { invoke, Stop, type AttemptHost, type Store } from '@restatedev/sessions/internal';
import { expect, test } from 'vitest';
import { points } from './testing.ts';
```

<!-- from: packages/examples/docs/testing.test.ts#host -->

```ts
/** One attempt of invocation `id` on key `key` of `points`, over `state`, the object's state. */
function attempt(state: Map<string, Uint8Array>, id: string, key = 'alice'): AttemptHost {
  const store: Store = {
    get: async (name) => state.get(name),
    set: (name, value) => void state.set(name, Uint8Array.from(value)),
    clear: (name) => void state.delete(name),
    sync: async () => {},
  };
  const signal = new AbortController().signal;
  const request = { id, target: { service: points.name, key }, attempt: 1, attemptCompletedSignal: signal };
  return {
    key,
    request: request as unknown as restate.SessionRequest,
    stop: new Stop(),
    store,
    call: () => {
      throw new Error('this test makes no calls');
    },
    send: () => {},
    cancel: () => {},
  };
}
```

Give the same `Map` to every attempt, and the same request id to the attempts of one invocation:

<!-- from: packages/examples/docs/testing.test.ts#test -->

```ts
test('an award counts once, however many attempts run it', async () => {
  const state = new Map<string, Uint8Array>();
  expect(await invoke(points, 'award', attempt(state, 'inv_1'), 10)).toBe(10);
  // A retry: the same invocation id, over the state the first attempt left.
  expect(await invoke(points, 'award', attempt(state, 'inv_1'), 10)).toBe(10);
  // Another invocation counts.
  expect(await invoke(points, 'award', attempt(state, 'inv_2'), 5)).toBe(15);
});
```

- The handler runs with its real `ctx.db`, over the native addon, so the test needs the addon installed (or built,
  in this repository).
- `invoke` resolves with the handler's result once the attempt's database is saved, and rejects as the handler would
  end: an SQL error as a `TerminalError`, an error you throw as it is.
- To test what a retry finds after a failure, run an attempt that fails (with a host whose `call` throws, say), then
  the next attempt over the same `Map`.
- `call` must return a promise of the answer with an `invocationId` promise on it; `send` and `cancel` receive what the
  handler sends and cancels. A `tx.send` reaches `send` at its transaction's commit.
- There is no VM here: nothing heartbeats, nothing suspends, and a cancellation happens only if the test calls the
  `Stop`'s `cancel`.
- `@restatedev/sessions/internal` exists for tests and for the libraries of this repository. Inside the repository,
  `@restatedev/sessions/test/support` (`fakeHost`, `sqlAttempt`, `memoryStore`) has richer hosts; the published package
  does not include it.

## Agents without a model

A test of an agent's turns needs a model that answers the same every run, with no key and no network: a turn cut off
in a tool call must call the same tool when run again. Each framework has a way to plug one in:

- **pi**: pi-ai's `fauxProvider` (`@earendil-works/pi-ai/providers/faux`), set on the `models` you give `ask`.
- **LangGraph**: a `BaseChatModel` of your own whose `_generate` returns `AIMessage`s with fixed `tool_calls`.
- **OpenCode**: an HTTP provider, with `options.fetch` answering its requests from a script.

This repository's own fakes are in [`packages/agents/test/fakes`](../../packages/agents/test/fakes). With them, a test
can end an attempt in the middle of a tool (its `Stop`'s `end`) and check what the next attempt does: the same call id
in pi and LangGraph, the restart notice in OpenCode ([turns](../agents/turns.md#a-turn-cut-off-in-a-tool-call-and-resumed)).

## Against a real Restate

Run the program and a Restate server, register the program, and call it through Restate's ingress. Restate runs from
its session objects image ([getting started](../start/first-session.md#run-it)):

```sh
node notes.ts
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  ghcr.io/restatedev/restate:1.8.2-sessions
npx @restatedev/restate -y deployments register http://host.docker.internal:9080
curl localhost:8080/notes/alice/add --json '"Buy milk"'
```

- Restate's UI, at <http://localhost:9070>, shows each invocation, its attempts and its errors.
- To see an attempt shut down or suspend without waiting a minute, shorten Restate's inactivity timeout and the
  heartbeat with it: the repository's tests run Restate with `RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT` set to 3
  seconds (`-e RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT=3s` on `docker run`) and the services with
  `RESTATE_SESSIONS_HEARTBEAT=750`.
- What needs Restate: heartbeats, suspension, cancellations from Restate, `ctx.invocation.storage` and signals (which
  throw a `TerminalError` without a VM), and a SIGTERM.
- [`packages/e2e`](../../packages/e2e/README.md) holds this repository's tests against a real server, a model for your
  own: [`crash.ts`](../../packages/e2e/crash.ts) kills services and the server mid-transfer and checks the balances,
  [`concurrency.ts`](../../packages/e2e/concurrency.ts) awaits calls and database calls together, and
  [`explicit-recovery.ts`](../../packages/e2e/explicit-recovery.ts) checks keep-alive and shutdowns.

## Exactly

- [S-1](../semantics.md#attempts), [S-2](../semantics.md#attempts): an attempt runs from the first line, over the
  state as committed, which is what the `Map` carries.
- [S-31](../semantics.md#calls-and-sends-across-attempts): a transaction's sends are made once it commits.
- [S-33](../semantics.md#how-an-attempt-ends), [S-34](../semantics.md#how-an-attempt-ends): how an attempt ends.
- [S-9](../semantics.md#keep-alive), [A-4](../semantics.md#restate): the heartbeat and the inactivity timeout, which
  only a real Restate applies.
