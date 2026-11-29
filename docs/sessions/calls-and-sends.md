# Calls and sends

A handler reaches other services, virtual objects, workflows and session objects through `ctx.rpc` (a call, which
returns the answer) and `ctx.send` (a one-way message). This page shows both, the sends that commit with a transaction
(`tx.send`), and the idempotency keys that make a retry reach the same invocation.

## Example

An order per key. Placing it reserves stock with a call, and schedules the order's expiry with the transaction that
records it:

<!-- from: packages/examples/docs/calls-and-sends.ts#place -->

```ts
async function place(ctx: restate.SessionContext, { sku, qty }: Order) {
  // A typed client. An object takes its key; the options apply to every call the client makes.
  const options = { idempotencyKey: `${ctx.request.id}:reserve` };
  const reserved = await ctx.rpc(stock, sku, options).reserve({ order: ctx.key, qty });
  if (!reserved) throw new restate.TerminalError(`no ${sku} left`);
  await ctx.db.transaction(async (tx) => {
    // A retry finds the order committed, with its send: it sends nothing more.
    if (await tx.get('SELECT 1 FROM orders WHERE id = ?', [ctx.request.id])) return;
    await tx.execute('INSERT INTO orders (id, sku, qty) VALUES (?, ?, ?)', [ctx.request.id, sku, qty]);
    // Made once this transaction commits, and never if it rolls back.
    tx.send(orders, ctx.key, { delay: { minutes: 30 } }).expire();
  });
  return 'placed';
}
```

When it expires, the order releases the stock with a send:

<!-- from: packages/examples/docs/calls-and-sends.ts#expire -->

```ts
async function expire(ctx: restate.SessionContext) {
  const order = await ctx.db.get<{ sku: string }>('SELECT sku FROM orders');
  if (order === undefined) return;
  // A one-way message, made at once. With its key, Restate drops the repeat a retry makes.
  ctx.send(stock, order.sku, { idempotencyKey: `${ctx.request.id}:release` }).release(ctx.key);
  // A target known only at run time: untyped, and JSON unless you pass serdes.
  ctx.send({ service: 'audit', handler: 'record', input: `expired ${ctx.key}` });
}
```

## On a retry

- **`ctx.rpc`** makes the call again on every attempt that reaches it. The package makes up no idempotency key. With
  one, the call reaches the invocation the first call started, whatever its input, and gets its result.
- **`ctx.send`** is made at once, on every attempt that reaches it. With an idempotency key, Restate drops the repeat.
- **`tx.send`** is stored in the transaction's commit, in a record called `outbox`, and made right after the commit's
  write. A second commit empties the outbox before `transaction()` resolves. If the attempt ends between the two, the
  next exclusive attempt makes the sends left in the outbox when it starts, with the same keys. So every send of a
  committed transaction is made once, and the sends of one that rolled back are never made.
- Each `tx.send` has the idempotency key `transaction/<random id>/<index>`, unless you give it one. The random id is
  new for every transaction. A retry that runs the transaction again records new sends: check for the work first, as
  `place` does.
- An attempt that ends between the two commits sees `transaction()` reject, although the transaction committed.
- Known limit: a delayed `tx.send` made again after a crash waits for what remains of its delay counted from the end
  of the transaction's body; the send its commit made counts from the commit.
- After the attempt ended, `ctx.send` is dropped and `ctx.rpc` rejects.

## Idempotency keys

- Build a key from a stable id (`ctx.request.id`, or an id from the input) and what the call is for, as
  `${ctx.request.id}:reserve` does.
- Restate scopes a key to the target handler, and keeps it for the target's idempotency retention, one day by default.
- A key names one call. Two calls of the same handler through one keyed client are one invocation: make a client per
  call.
- A key fits a call whose input is the same on every attempt. If the input depends on what the attempt read, put that
  in the key, or use none.
- A call that may wait long (and so may [suspend](long-work.md)) needs a key: the attempt that resumes makes it again.

## Options

- `ctx.rpc(service, options?)`, `ctx.rpc(object, key, options?)`: a typed client. An object or a workflow without a
  key, or a service with one, throws a `TerminalError`.
- `ctx.rpc({ service, key, handler, input, inputSerde, outputSerde, idempotencyKey, headers })`: a call to a target known
  only at run time. `ctx.send` takes the same shapes.
- Call options: `idempotencyKey`, `headers`. Send options add `delay`, in milliseconds or a `Duration`.
- A send returns nothing, and no invocation id. When you need a call's result, make the call before the transaction,
  with a key, and record its outcome in the transaction.
- `ctx.send` and `ctx.rpc` take a `restate.remote` handle in place of a definition, for something another program
  serves ([the package README](../../packages/sessions/README.md#defining-a-session-object)).

## Exactly

- [S-28](../semantics.md#suspension): after a suspension, a call without a key starts a new invocation.
- [S-29](../semantics.md#calls-and-sends-across-attempts): `ctx.rpc` passes the key unchanged, and makes none up.
- [S-30](../semantics.md#calls-and-sends-across-attempts): `ctx.send` is made at once, and dropped after the attempt.
- [S-31](../semantics.md#calls-and-sends-across-attempts), [S-32](../semantics.md#calls-and-sends-across-attempts):
  the outbox; the delayed send after a crash is a known limit.
- [S-13](../semantics.md#keep-alive): after the attempt's end, `ctx.rpc` rejects and `ctx.send` is dropped.
- [A-9](../semantics.md#restate), [A-11](../semantics.md#restate),
  [A-45](../semantics.md#further-framework-and-storage-assumptions): keys and their retention, commands stored in
  order, one keyed client.
- [Known limits](../semantics.md#7-known-limits-and-open-decisions): the S-31, S-32 row.
