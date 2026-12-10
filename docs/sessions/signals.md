# Invocation storage and signals

A handler's `ctx.invocation` holds what belongs to its invocation alone: a key/value storage that every attempt of the
invocation finds, and the signals the invocation received. Called with another invocation's id, it sends that
invocation a signal. This page shows how to wait for signals and handle each once, keeping the position in that
storage, and how to send one.

## Example

`collect` counts the votes sent to its invocation as signals named `vote`, one per voter, until `voters` have voted:

<!-- from: packages/examples/docs/signals.ts#collect -->

```ts
async function collect(ctx: restate.SessionContext, voters: number) {
  const votes = ctx.invocation.signal<Vote>('vote');
  // The index of the first vote not read yet, as an earlier attempt left it.
  let position = (await ctx.invocation.storage.get<number>('position')) ?? 0;
  for (;;) {
    const tally = await ctx.db.query<{ choice: string; votes: number }>(
      'SELECT choice, count(*) AS votes FROM votes WHERE invocation = ? GROUP BY choice ORDER BY choice',
      [ctx.request.id],
    );
    if (tally.reduce((counted, row) => counted + row.votes, 0) === voters) return tally;
    const { voter, choice } = await votes.readAt(position);
    // One vote per voter: a vote sent again, or read again by a later attempt, inserts nothing.
    await ctx.db.execute('INSERT OR IGNORE INTO votes (invocation, voter, choice) VALUES (?, ?, ?)', [
      ctx.request.id,
      voter,
      choice,
    ]);
    ctx.invocation.storage.set('position', ++position);
  }
}
```

A voter sends its vote to the poll's invocation, by its id:

<!-- from: packages/examples/docs/signals.ts#cast -->

```ts
async function cast(ctx: restate.SessionContext, { invocationId, choice }: { invocationId: string; choice: string }) {
  // Resolves once Restate applied the send. A retry sends it again, which collect counts once.
  await ctx.invocation(invocationId).signal<Vote>('vote').resolve({ voter: ctx.key, choice });
}
```

<!-- from: packages/examples/docs/signals.ts#object -->

```ts
export const poll = restate.sessionObject({
  name: 'poll',
  schema: ['CREATE TABLE votes (invocation TEXT, voter TEXT, choice TEXT NOT NULL, PRIMARY KEY (invocation, voter))'],
  handlers: { collect },
});

export const voter = restate.sessionObject({ name: 'voter', handlers: { cast } });
```

```sh
curl localhost:8080/poll/lunch/collect/send --json '3'  # answers with the invocation's id, inv_…
curl localhost:8080/voter/alice/cast --json '{"invocationId": "inv_…", "choice": "pizza"}'  # once per voter
curl localhost:8080/restate/invocation/inv_…/attach     # the count, once three have voted
```

Restate's admin API sends a signal too, with the payload as its body:
`curl localhost:9070/invocations/inv_…/signals/vote --json '{"voter": "dave", "choice": "sushi"}'`.

|            | The key's database (`ctx.db`)                       | Invocation storage (`ctx.invocation.storage`) |
| ---------- | --------------------------------------------------- | --------------------------------------------- |
| Belongs to | the key: every invocation of it, handlers and views | one invocation, and every attempt of it       |
| Ends       | never: it is the key's state                        | with the invocation                           |
| Holds      | tables, written in transactions                     | JSON values by name                           |

## What happens

```mermaid
sequenceDiagram
    participant R as Restate
    participant A1 as attempt 1
    participant A2 as attempt 2
    Note over R: alice's vote arrives before the handler reads it
    A1->>R: read vote 0
    R-->>A1: alice: pizza, at once
    A1->>R: commit alice's row, then store position = 1
    A1->>R: read vote 1
    Note over A1,R: nothing written for the inactivity timeout
    R--xA1: shut down: the invocation suspends on the read
    Note over R: bob's vote arrives and wakes the invocation
    R->>A2: attempt 2 runs collect from its first line
    A2->>R: get position: 1
    A2->>R: read vote 1
    R-->>A2: bob: sushi, at once
```

- `ctx.invocation.signal(name)` reads the signals of that name the invocation received: one queue per name, in the
  order they arrived, from 0, kept for as long as the invocation runs. `readAt(i)` is the signal at `i`, for every
  attempt that asks, as often as it asks: reading consumes nothing.
- `readAt(i)` waits for that signal, and is answered at once if it has arrived. It is a wait on Restate, as a call is:
  an attempt that waits past the inactivity timeout outside `ctx.working` and `ctx.stoppable` is shut down, the
  invocation suspends, and the signal starts the next attempt from the handler's first line
  ([long work](long-work.md#what-suspends)). A cancellation rejects it with a `CancelledError`
  ([cancellation](cancellation.md)).
- The receiver keeps no position. A handler that handles each signal once keeps its own, as `collect` keeps
  `position` in `ctx.invocation.storage`.
- Storing the position and committing the row are two writes. An attempt that ends between them (a crash, a SIGTERM)
  leaves the row without the position, and the next attempt reads that signal again: `collect` keys its row by the
  voter, so the second insert does nothing. Work that is a database write can keep its position in a table of its own
  instead, in the same transaction: then the two are one commit.
- The index is an integer from 0 to 2^32−1; another rejects with a `TerminalError` of code 400.
- Send a signal from another key or service, or from the admin API, not from a handler of the waiting invocation's own
  key: that handler waits in the key's queue until the waiting invocation ends, which waits for the signal.
- A payload is read as JSON, whatever the handler's `serde` option. A signal that carries nothing reads as
  `undefined`; one that carries a failure rejects `readAt` with its `TerminalError`.

## Sending

- `ctx.invocation(invocationId).signal(name)` has `resolve(payload)` and `reject(reason)`, as the Restate SDK's
  context has. Each returns a promise that resolves once Restate applied the send: it is on record, and on its way to
  the invocation, which keeps it. The payload is written as JSON; a `reason` that is a string is the message of a
  `TerminalError` of code 500.
- Every attempt that reaches a send sends again, and each send adds a signal to the target's queue: `cast` makes a
  retry's second vote harmless because `collect` counts one vote per voter.
- A send to an invocation that already ended resolves, and nothing receives it. An id that is not an invocation id
  rejects with a `TerminalError` (400), and nothing is sent.
- A send is not part of a transaction: made in a transaction's body, it is sent at once, and stays sent if the
  transaction rolls back.
- A cancellation of the sender neither refuses a send nor fails one that waits: a send that was applied cannot be taken
  back.

## The storage

- `get(key)` answers `null` for a key never set or cleared, and `keys()` lists the keys that have a value.
  `set(key, value)` and `clear(key)` return nothing, and Restate applies them in the order the attempt made its
  actions. Values are read and written as JSON, whatever the handler's `serde` option.
- Every attempt of the invocation finds it. Another invocation, of the same key or not, does not, and it ends with the
  invocation. It is not part of the key's database.
- A view has no `ctx.invocation`. On an attempt not served by Restate (a test's host, see [testing](../applications/testing.md)), its
  calls throw a `TerminalError`.

## Exactly

- [S-41](../semantics.md#invocation-storage-and-signals): the storage, and the two writes.
- [S-42](../semantics.md#invocation-storage-and-signals): a signal read, its payload, and how a cancellation and a
  shutdown take it.
- [S-43](../semantics.md#invocation-storage-and-signals): a signal sent, awaited until applied.
- [S-18](../semantics.md#cancellation), [S-19](../semantics.md#cancellation), [S-20](../semantics.md#cancellation): a
  read and a send under a cancellation.
- [S-25](../semantics.md#suspension), [S-28](../semantics.md#suspension): suspension, and the attempt that resumes.
- [A-50](../semantics.md#restate), [A-51](../semantics.md#restate), [A-52](../semantics.md#restate): what Restate
  keeps of an invocation's storage and signals, and what an applied send is.
- [Known limits](../semantics.md#7-known-limits-and-open-decisions): the S-41 row.
