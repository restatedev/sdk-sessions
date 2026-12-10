# Cancellation

Restate cancels an invocation through its admin API, or when another handler calls `ctx.cancel` with its id. This page
says what a cancellation does to a session object's handler, to the calls it made and to its database, and how a
handler reacts to one.

## Example

A cancellation reaches the handler once, as a `CancelledError`. This handler records it, then ends as cancelled:

<!-- from: packages/examples/docs/cancellation.ts#compensate -->

```ts
async function checkout(ctx: restate.SessionContext, amount: number) {
  // The checkout's row, under its invocation id: the Stop view cancels only a checkout it finds without a receipt.
  await ctx.db.execute('INSERT OR IGNORE INTO checkouts (id) VALUES (?)', [ctx.request.id]);
  try {
    const options = { idempotencyKey: `${ctx.request.id}:charge` };
    const receipt = await ctx.rpc(payments, options).charge(amount);
    await ctx.db.execute('UPDATE checkouts SET receipt = ? WHERE id = ?', [receipt, ctx.request.id]);
    return receipt;
  } catch (error) {
    if (!(error instanceof restate.CancelledError)) throw error;
    // The cancellation reached the handler once. The calls after it work.
    await ctx.db.execute('INSERT OR IGNORE INTO cancelled (id) VALUES (?)', [ctx.request.id]);
    throw error;
  }
}
```

A view runs beside the handlers, so it can cancel the handler that runs for its key: a Stop button. It takes the id
Restate gave the invocation to cancel (`inv_…`), which that invocation's handler sees as `ctx.request.id`. The caller
learns it by sending the request with Restate's `/send`, which answers with it (`{"invocationId": "inv_…"}`). A view
cancels whatever invocation id it is given, so this one first checks that the id is a checkout of its key that has no
receipt yet: the row `checkout` wrote under its `ctx.request.id` before it called anything.

<!-- from: packages/examples/docs/cancellation.ts#stop -->

```ts
async function stop(ctx: restate.ViewContext, invocationId: string) {
  // Only a checkout of this key that has no receipt yet: not any invocation id a caller names.
  const open = await ctx.db.get('SELECT 1 FROM checkouts WHERE id = ? AND receipt IS NULL', [invocationId]);
  if (open === undefined) throw new restate.TerminalError(`no checkout ${invocationId} without a receipt here`);
  // A view runs beside the handler of the same key, so it can cancel it.
  ctx.cancel(invocationId);
}
```

## How a cancellation reaches the handler

```mermaid
flowchart TD
    C["Restate cancels the invocation"] --> P{"ctx.rpc results or signal reads pending?"}
    P -- yes --> R["each rejects with CancelledError, and the calls are cancelled"]
    P -- no --> S{"ctx.stoppable scope open, paused or not?"}
    S -- yes --> G["its signal aborts with CancelledError"]
    S -- no --> O["owed to the next ctx.db call, ctx.rpc, signal read or ctx.stoppable"]
    R --> D["delivered"]
    G --> D
    O --> D
    D --> E{"the function settles"}
    E -- rejects --> X["the invocation ends with CancelledError (409)"]
    E -- returns --> V["the invocation answers with the value"]
```

- The calls cancelled are this attempt's `ctx.rpc` calls whose result had not arrived, awaited or not. Calls of
  earlier attempts, calls made afterwards, and sends are not cancelled.
- An owed cancellation fails the next `ctx.db` call (a statement, a transaction), `ctx.rpc` or signal read before it
  issues anything, or aborts the signal of the next `ctx.stoppable` from its start.
- A cancellation never fails `ctx.send`, `ctx.cancel`, `tx.send`, or a `ctx.db` call already under way: a transaction
  that has begun commits. So a `CancelledError` from `ctx.db` means the call did nothing. Nor does it fail the
  session's own work (the database's open and schema, its save at the end), `ctx.invocation.storage`'s `get` and
  `keys`, or a signal send ([signals](signals.md#sending)): these leave it owed.
- A transaction body that awaits a `ctx.rpc` the cancellation rejects fails and rolls back, unless it catches the
  error.
- Once delivered, by any path, a function that rejects ends the invocation with a `CancelledError`, whatever it threw.
  One that returns answers with its value. The save of the database that follows can still fail the attempt.
- Work in `ctx.stoppable` learns of the cancellation from the signal alone, and it is not also owed to the next call:
  the database calls the work makes as it stops are stored.

## After a crash or a shutdown

- A cancellation still owed when the attempt ends is dropped. The next attempt learns of it before the function starts,
  and starts with it owed: its first `ctx.db` call or `ctx.rpc` fails with it.
- That next attempt's own opening of the database is not failed.
- Once Restate shut the attempt down, an owed cancellation is not delivered in it: a `ctx.rpc` rejects with the
  attempt's end, and so do the database calls (known limit: the first call on the closed database rejects with a plain
  `Error`, "the database is closed", not `AttemptShutDown`).
- A cancellation that arrives while the invocation waits for a retry takes effect only when the retry is due (Restate's
  behaviour).

## A cancellation of a suspended invocation

- A suspension names the cancel signal, so cancelling a suspended invocation starts its next attempt, with the
  cancellation owed.
- Known limit: the call the invocation was suspended on is not cancelled, and runs to its end.
- An invocation suspended by an attempt that already knew of a cancellation stays suspended until a call answers.

## Options

- `explicitCancellation: true` (a handler option): a cancellation only aborts the stop signal. Nothing rejects, no
  call is cancelled, nothing is owed, and the function's own outcome ends the invocation.

<!-- from: packages/examples/docs/cancellation.ts#explicit -->

```ts
const draft = {
  // A cancellation only aborts the stop signal: the handler decides how it ends.
  explicitCancellation: true,
  handler: async (ctx: restate.SessionContext, text: string) => {
    const words: string[] = [];
    await ctx.stoppable(async (signal) => {
      for (const word of text.split(' ')) {
        if (signal.aborted) break;
        words.push(await polish(word));
      }
    });
    const done = words.join(' ');
    await ctx.db.execute('INSERT OR IGNORE INTO drafts (id, text) VALUES (?, ?)', [ctx.request.id, done]);
    return done;
  },
};
```

- `ctx.cancel(id)` issues the cancellation at once and returns nothing; handlers and views both have it. An id that
  does not start with `inv` throws a `TerminalError`. A retry cancels again: get the id from something every attempt
  reads the same (a call with an idempotency key, the input), not from what is running at that moment.
- A kill, through Restate's admin API, is not a cancellation: it ends the invocation at once, and the handler learns
  nothing of it. Use it when a handler does not stop; [agents](../agents/turns.md#how-a-turn-ends) says what a killed
  turn leaves.
- Known limit: a call the handler does not await (`void ctx.rpc(…)`) also takes the cancellation, so the next `ctx.db`
  call is not failed and a handler that returns answers.

## Exactly

- [S-15](../semantics.md#the-stop-signal): the stop signal.
- [S-16](../semantics.md#cancellation), [S-17](../semantics.md#cancellation), [S-18](../semantics.md#cancellation),
  [S-19](../semantics.md#cancellation), [S-20](../semantics.md#cancellation), [S-21](../semantics.md#cancellation),
  [S-22](../semantics.md#cancellation), [S-23](../semantics.md#cancellation), [S-24](../semantics.md#cancellation):
  delivery, what is cancelled, what never fails, how the invocation ends, suspended invocations.
- [S-14](../semantics.md#keep-alive): database calls after the attempt's end.
- [S-36](../semantics.md#how-an-attempt-ends): `ctx.cancel`.
- [A-6](../semantics.md#restate), [A-7](../semantics.md#restate), [A-8](../semantics.md#restate),
  [A-13](../semantics.md#restate): what Restate does at a cancellation.
- [Known limits](../semantics.md#7-known-limits-and-open-decisions): the S-24, S-18, S-14 and A-13 rows.
