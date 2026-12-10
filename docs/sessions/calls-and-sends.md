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

When it expires, the order releases the stock with a send, and removes itself:

<!-- from: packages/examples/docs/calls-and-sends.ts#expire -->

```ts
async function expire(ctx: restate.SessionContext) {
  const order = await ctx.db.get<{ sku: string }>('SELECT sku FROM orders');
  if (order === undefined) return;
  // A one-way message, made at once. With its key, Restate drops the repeat a retry makes.
  ctx.send(stock, order.sku, { idempotencyKey: `${ctx.request.id}:release` }).release(ctx.key);
  // A target known only at run time: untyped, and JSON unless you pass serdes. Keyed too, for the same reason.
  ctx.send({
    service: 'audit',
    handler: 'record',
    input: `expired ${ctx.key}`,
    idempotencyKey: `${ctx.request.id}:audit`,
  });
  // Last: a retry after this finds no order and sends nothing; one before it sends again, under the same keys.
  await ctx.db.execute('DELETE FROM orders');
}
```

## Which one

|            | In                 | Returns    | Made                               | On a retry                                          |
| ---------- | ------------------ | ---------- | ---------------------------------- | --------------------------------------------------- |
| `ctx.rpc`  | a handler, a view  | the answer | at once                            | made again; with a key, gets the first's result     |
| `ctx.send` | a handler          | nothing    | at once, or after its `delay`      | made again; with a key, Restate drops the repeat    |
| `tx.send`  | a transaction body | nothing    | with the commit, never on rollback | made again only by a transaction that commits again |

```mermaid
sequenceDiagram
    participant H as place
    participant TX as transaction
    participant R as Restate
    H->>TX: INSERT the order
    H->>TX: tx.send(orders, key).expire(), kept until the commit
    alt the body resolves
        TX->>R: one atomic group: the pages, the head, the send
        R-->>H: applied: the row and the send, together
    else the body rejects
        TX->>TX: rolled back: no row, no send
    end
```

## On a retry

- **`ctx.rpc`** makes the call again on every attempt that reaches it. The package makes up no idempotency key. With
  one, the call reaches the invocation the first call started, whatever its input, and gets its result.
- Not a workflow's `run`: it runs once per workflow key, and a call made again (from a resumed attempt, under the same
  idempotency key too) fails with a `TerminalError`, "the workflow method was already invoked", instead of getting its
  result. To wait for what a workflow decides, call a shared handler of it that awaits the result (a durable
  promise): a call made again with the key gets the same answer
  ([a tool that waits for a person](../agents/tools.md#waiting-for-a-person)).
- **`ctx.send`** is made at once, on every attempt that reaches it. With an idempotency key, Restate drops the repeat.
- **`tx.send`** rides the transaction's commit: the commit is one atomic group, its rows and then its sends, which
  Restate applies whole or not at all. So the sends of a committed transaction are made once per commit, and those of
  one that rolled back are never made; nothing is left to send after a crash.
- A retry that runs the transaction again commits again, with its sends: check for the work first, as `place` does.
  A send keeps the idempotency key you give it, and gets none of the package's.
- A transaction that writes nothing sends in a group of its own, which leaves nothing in the database: every
  attempt that reaches it sends again. Give those sends an idempotency key.
- A delayed `tx.send` counts its delay from the commit.
- After the attempt ended, `ctx.send` is dropped and `ctx.rpc` rejects.
- A `ctx.send` in a transaction body is made at once, and stays made if the transaction rolls back. Use `tx.send`
  there.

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
- A send or call with an empty idempotency key, or a send with a negative delay, throws a `TerminalError` of code 400,
  and is not made.
- A send returns nothing, and no invocation id. When you need a call's result, make the call before the transaction,
  with a key, and record its outcome in the transaction.
- `ctx.send` and `ctx.rpc` take a `restate.remote` handle in place of a definition, for something another program
  serves ([the package README](../../packages/sessions/README.md#defining-a-session-object)).

## Exactly

- [S-28](../semantics.md#suspension): after a suspension, a call without a key starts a new invocation.
- [S-29](../semantics.md#calls-and-sends-across-attempts): `ctx.rpc` passes the key unchanged, and makes none up.
- [S-30](../semantics.md#calls-and-sends-across-attempts): `ctx.send` is made at once, and dropped after the attempt.
- [S-31](../semantics.md#calls-and-sends-across-attempts), [S-32](../semantics.md#calls-and-sends-across-attempts):
  a transaction's sends ride its commit.
- [S-13](../semantics.md#keep-alive): after the attempt's end, `ctx.rpc` rejects and `ctx.send` is dropped.
- [A-9](../semantics.md#restate), [A-11](../semantics.md#restate),
  [A-45](../semantics.md#further-framework-and-storage-assumptions): keys and their retention (not for a workflow's
  `run`), commands stored in order, one keyed client.
- [Known limits](../semantics.md#7-known-limits-and-open-decisions): the S-31, S-32 row.
