# Transactions and retry safety

Every standalone write commits independently. Use `ctx.db.transaction` when several statements describe one change, such as updating inventory and recording the reservation that explains the update.

A successful commit becomes visible to future invocations and attempts. If the process dies after Restate applies the commit but before the caller gets an answer, the retry starts at the top and sees the committed change. The transaction body can still run twice, so make its first decision a lookup by stable identity.

## Record the outcome with the mutation

In this example, a grant ID identifies a particular credit. An application can derive it from a validated client operation ID so repeated submissions also deduplicate.

```ts
async function credit(ctx: SessionContext, grant: Grant) {
  return ctx.db.transaction(async (tx) => {
    const prior = await tx.get<{ amount: number; balance: number }>(
      'SELECT amount, balance FROM receipts WHERE id = ?',
      [grant.id],
    );
    if (prior) {
      if (prior.amount !== grant.amount) {
        throw new TerminalError('Grant ID was already used for a different amount.');
      }
      return prior.balance;
    }

    await tx.execute('UPDATE account SET balance = balance + ?', [grant.amount]);
    const row = await tx.get<{ balance: number }>('SELECT balance FROM account');
    if (!row) throw new TerminalError('Account is missing');

    await tx.execute('INSERT INTO receipts VALUES (?, ?, ?)', [grant.id, grant.amount, row.balance]);
    return row.balance;
  });
}
```

Here the schema initializes one account row and `receipts(id, amount, balance)` has `id` as its primary key. Validate amounts before you enter the transaction. Storing the response matters when later invocations can change the balance. A request identified by the same grant still returns the receipt for that grant.

```mermaid
sequenceDiagram
    participant A as Attempt 1
    participant D as Database
    participant B as Attempt 2
    A->>D: Look up grant receipt
    D-->>A: No receipt
    A->>D: Commit credit and receipt together
    Note over A: Process dies before returning
    B->>D: Look up same grant receipt
    D-->>B: Stored amount and balance
    B->>B: Return stored balance
```

Use `ctx.request.id` when deduplication is about attempts of one invocation. Use an application operation ID when the same business action can arrive through multiple invocations. Check that repeated IDs refer to the same input.

## Keep the transaction boundary short

SQL operations on a database are serialized in call order, even when awaited with `Promise.all`. Use `tx` inside the transaction callback. Calling the outer `ctx.db` from that callback is refused, and work queued before the transaction can deadlock if the callback waits on it and it needs the held database. A transaction handle expires when its body finishes.

Group database changes that must become visible together. External calls have their own failure boundary, so use a keyed RPC plus a receipt, or enqueue a send with the commit. [Calls, sends, and commit](communication.md) compares both patterns.

[Upstream retries](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/sessions/retries.md) · [Transaction contract](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/sessions/database.md#order-and-transactions) · [Transaction tests](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/sessions/test/transaction.test.ts).
