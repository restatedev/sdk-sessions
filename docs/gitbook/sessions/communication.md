# Calls, sends, and commit

| API                                        | Use it when                            | Behavior across attempts                                                           |
| ------------------------------------------ | -------------------------------------- | ---------------------------------------------------------------------------------- |
| `ctx.rpc(target, options).handler(input)`  | You need the callee's answer           | Issues the call again. A stable key reuses the callee invocation within retention. |
| `ctx.send(target, options).handler(input)` | You want to dispatch work immediately  | Issues the send again. A stable key deduplicates within retention.                 |
| `tx.send(target, options).handler(input)`  | The send should accompany a SQL commit | Restate applies writes and sends together. A fresh commit can issue a fresh send.  |

For a keyed object or workflow, pass its key between the target and options. A regular service takes only target and options. A literal target is useful when the service or handler is selected at runtime.

```ts
const reservation = await ctx
  .rpc(inventory, sku, {
    idempotencyKey: `${ctx.request.id}:reserve`,
  })
  .reserve({ orderId: ctx.key, count });
```

A key identifies one call to that target. Give it a distinct purpose and stable input. Two calls of the same target under the same key can reuse the first result even if the second payload differs. The repository documents one day as the normal idempotency retention. Keep a domain receipt at the receiver when repeat requests can arrive after it.

## Send only when the change commits

If an order must expire after 30 minutes, store its receipt and enqueue the expiry in the same commit.

```ts
await ctx.db.transaction(async (tx) => {
  const prior = await tx.get('SELECT 1 FROM orders WHERE id = ?', [orderId]);
  if (prior) return;

  await tx.execute('INSERT INTO orders (id, sku) VALUES (?, ?)', [orderId, sku]);
  tx.send(orders, ctx.key, { delay: { minutes: 30 } }).expire(orderId);
});
```

```mermaid
sequenceDiagram
    participant H as Order handler
    participant D as SQL transaction
    participant R as Restate
    H->>D: Insert order and add expiry send
    alt Body completes
        D->>R: Commit SQL and send in one group
        R-->>H: Commit acknowledged
        R->>R: Deliver expiry after delay
    else Body fails
        D->>D: Roll back changes and discard send
    end
```

The receipt check prevents a retry from making a second commit and scheduling a second expiry. If a transaction has only sends, there is no SQL receipt. Its sends need stable idempotency keys when repetition matters.

An immediate `ctx.send` has its own lifecycle, even if called inside the callback. Use `tx.send` for a message that should roll back with the database change. The transaction groups the local state change and dispatch, while the callee runs separately.

For a workflow result you intend to wait for again after suspension, call a **shared** handler that awaits a durable promise. Reinvoking a workflow's one-time `run` is an error. [Approvals and long waits](../agents/signals.md) shows that in an agent tool.

[Calls and sends guide](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/sessions/calls-and-sends.md) · [Invocation action semantics](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/semantics.md#calls-and-sends-across-attempts) · [Call signatures](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/sessions/src/calls.ts).
