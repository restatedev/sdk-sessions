# Retries

A session object's handler is not replayed from a journal: when an attempt fails, Restate runs the handler again from
its first line, against what its database holds. This page shows how to write a handler that gives the same result
however many times it runs.

## Example

Record an id that is the same on every attempt together with the write, and let the database skip a write it already
has:

<!-- from: packages/examples/docs/retries.ts#award -->

```ts
async function award(ctx: restate.SessionContext, points: number) {
  // The same on every attempt of this invocation, and different in the next invocation.
  const id = ctx.request.id;
  await ctx.db.execute('INSERT OR IGNORE INTO awards (id, points) VALUES (?, ?)', [id, points]);
  const row = await ctx.db.get<{ total: number }>('SELECT coalesce(sum(points), 0) AS total FROM awards');
  return row?.total ?? 0;
}
```

`ctx.request.id` is the invocation id. An id from the input (an order id, a transfer id) works the same way, and also
makes a request the caller sends twice count once:

| Record the write under | It counts once across                                                                              |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| `ctx.request.id`       | the attempts of one invocation: crashes, shutdowns, suspensions                                    |
| an id from the input   | those, and the invocations a caller sends with the same id, beyond Restate's idempotency retention |

A row found under an id from the input may hold other values than the request: compare them, and refuse a request that
reuses an id for something else, rather than answering it with the first one's result.

A call is made again by every attempt that reaches it. Give it an idempotency key built from a stable id, so that a
retry reaches the first attempt's call and gets its result:

<!-- from: packages/examples/docs/retries.ts#redeem -->

```ts
async function redeem(ctx: restate.SessionContext, reward: string) {
  // A retry makes the call again. With this key, it reaches the first attempt's call and gets its result.
  const code = await ctx.rpc(rewards, { idempotencyKey: `${ctx.request.id}:issue` }).issue(reward);
  await ctx.db.execute('INSERT OR IGNORE INTO redeemed (id, code) VALUES (?, ?)', [ctx.request.id, code]);
  return code;
}
```

## An attempt and its retry

```mermaid
sequenceDiagram
    participant R as Restate
    participant A1 as attempt 1
    participant A2 as attempt 2
    participant DB as the key's database
    R->>A1: start invocation inv_1
    A1->>DB: INSERT OR IGNORE (inv_1, 10)
    DB-->>A1: committed
    Note over A1: the process dies before it answers
    R->>A2: retry inv_1: a new context, the same request id
    A2->>DB: INSERT OR IGNORE (inv_1, 10)
    DB-->>A2: the row is there: ignored
    A2->>DB: SELECT sum(points)
    A2-->>R: the total, counting 10 once
```

- Each attempt runs the function from its first line, with a new context. Nothing of an earlier attempt's JavaScript
  state carries over.
- What an attempt finds of earlier attempts is the database as committed. It does not get the results of the calls an
  earlier attempt made: it makes them again.

## What starts another attempt

- A crash: the process dies, or its connection to Restate breaks.
- An error that is not a `TerminalError`. Restate retries after the error's `retryAfter` (milliseconds or a
  `Duration`), or as Restate's retry policy says, which can pause the invocation.
- A shutdown: Restate closes an attempt it has heard nothing from for its inactivity timeout (a minute by default). The
  next attempt starts when a call it waited for answers, or at once if it waited for none. See
  [long work](long-work.md).

A `TerminalError` ends the invocation with that error, and no attempt follows. The handler option `asTerminalError`
maps errors of your choice to terminal ones. Neither kind of error undoes what the handler committed.

## Each operation on a new attempt

| Operation                      | What a new attempt that reaches it again does                                                                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.db`                       | Runs again, against the database as committed.                                                                                                                                         |
| `ctx.rpc`                      | Makes a new call. With an idempotency key, reaches the invocation the earlier call started, and gets its result.                                                                       |
| `ctx.send`                     | Sends again. With an idempotency key, Restate drops the repeat.                                                                                                                        |
| `tx.send`                      | A committed transaction's sends are not made again. A retry that runs the transaction again records new sends: check for the work first ([on a retry](calls-and-sends.md#on-a-retry)). |
| `ctx.working`, `ctx.stoppable` | Run their work again.                                                                                                                                                                  |

Restate keeps an idempotency key for the target's idempotency retention, one day by default. A retry after that makes
the call again.

## A handler of several steps

An order that records itself, reserves stock, charges a card, books a courier and confirms, from
[`basic/orders.ts`](../../packages/examples/basic/orders.ts). Each step is safe to reach again:

<!-- from: packages/examples/basic/orders.ts#place -->

```ts
async function place(ctx: restate.SessionContext, { sku, qty }: Order) {
  // The same on every attempt of this invocation: the order's id.
  const id = ctx.request.id;
  await ctx.span('record', () =>
    ctx.db.execute("INSERT OR IGNORE INTO orders (id, sku, qty, status) VALUES (?, ?, ?, 'placed')", [id, sku, qty]),
  );
  // A retry makes the call again; with this key, it gets the first call's result.
  const reserved = await ctx.span('reserve', () =>
    ctx.rpc(stock, sku, { idempotencyKey: `${id}:reserve` }).reserve({ order: id, qty }),
  );
  if (!reserved) throw new restate.TerminalError(`no ${sku} left`);
  // Kept alive while the provider answers, however long that takes.
  const charge = await ctx.span('charge', () => ctx.working(() => chargeCard(ctx.key, id)));
  const pickup = await ctx.span('courier', () => ctx.rpc(courier, { idempotencyKey: `${id}:courier` }).book(id));
  await ctx.span('confirm', () =>
    ctx.db.transaction(async (tx) => {
      // A retry finds the order paid, with its send: it sends nothing more.
      const order = await tx.get<{ status: string }>('SELECT status FROM orders WHERE id = ?', [id]);
      if (order?.status !== 'placed') return;
      await tx.execute("UPDATE orders SET status = 'paid', charge = ?, pickup = ? WHERE id = ?", [charge, pickup, id]);
      // Made once this transaction commits.
      tx.send(orders, ctx.key, { delay: { seconds: 30 } }).ship(id);
    }),
  );
  return 'paid';
}
```

- A crash before the first commit: the next attempt records the order.
- After it: `INSERT OR IGNORE` finds the row, and the keyed calls reach the first attempt's invocations and get their
  results.
- The charge runs again: `chargeCard` stands for a provider that charges an order once, by its id.
- After the confirming transaction committed: the next attempt finds the order paid, and sends nothing more.

Each `ctx.span` is a bar in Restate's UI, with the calls and commits made inside it under it.

## Exactly

- [S-1](../semantics.md#attempts), [S-2](../semantics.md#attempts): an attempt starts from the first line, and finds
  the database as committed and no call results.
- [S-3](../semantics.md#attempts): `ctx.request.id` is the invocation id, the same on every attempt.
- [S-11](../semantics.md#keep-alive): a shutdown with nothing pending starts the next attempt at once.
- [S-28](../semantics.md#suspension), [S-29](../semantics.md#calls-and-sends-across-attempts),
  [S-30](../semantics.md#calls-and-sends-across-attempts), [S-31](../semantics.md#calls-and-sends-across-attempts):
  calls and sends on a new attempt.
- [S-33](../semantics.md#how-an-attempt-ends): how the function's outcome ends the attempt; `retryAfter` and
  `asTerminalError`.
- [S-39](../semantics.md#spans): a span, and what is nested under it.
- [A-2](../semantics.md#restate), [A-3](../semantics.md#restate), [A-9](../semantics.md#restate): the invocation id,
  Restate's retries, idempotency keys.
