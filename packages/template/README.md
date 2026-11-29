# Tutorial: a wallet, from a database to an assistant

In this tutorial you build one application step by step: a wallet for every
user. It starts as a Restate virtual object, gets its own SQL database,
learns to move money safely between wallets, and ends with an AI assistant
on pi that keeps its conversation in a database of its own and deposits into
your wallet.

Each lesson is one file that runs on its own: the wallet so far, trimmed to
what the lesson needs, plus one new idea. The comment at the top of each file
explains the idea, and lists the commands to try it.

## Before you start

You need Node 24 or later, pnpm, and Rust (for the SQL addon). Once, at the
repository's root:

```sh
pnpm install && pnpm build
```

Then, from this directory, run a lesson, start Restate, and tell Restate
where the lesson is:

```sh
node src/01_object.ts                                                           # the lesson, on port 9080
npx @restatedev/restate-server                                                  # Restate, in another terminal
npx @restatedev/restate -y deployments register --force http://localhost:9080   # tell Restate where it is
curl localhost:8080/wallet/alice/hello
```

To move on, stop the lesson, start the next one, and run the `register`
command again. Keep Restate running: the wallets you filled in one lesson are
still there in the next, just as a real application keeps its data across
releases.

Lesson 09 uses OpenAI's models, with your API key in `OPENAI_API_KEY`.

## Part 1 · A database per key

| Lesson                                 | You learn                                              |
| -------------------------------------- | ------------------------------------------------------ |
| [`01_object.ts`](src/01_object.ts)     | A virtual object: handlers that Restate calls by key   |
| [`02_database.ts`](src/02_database.ts) | `ctx.db`: every wallet has its own SQL database        |
| [`03_views.ts`](src/03_views.ts)       | Views: reading the database while a handler is running |
| [`04_schema.ts`](src/04_schema.ts)     | Changing the tables of databases that already exist    |

## Part 2 · Changes that happen once

| Lesson                                       | You learn                                                     |
| -------------------------------------------- | ------------------------------------------------------------- |
| [`05_transaction.ts`](src/05_transaction.ts) | Transactions: spending fails as a whole, leaving no trace     |
| [`06_retries.ts`](src/06_retries.ts)         | Retries run a handler again: an id makes a deposit count once |
| [`07_calls.ts`](src/07_calls.ts)             | Calling another object, with an idempotency key               |
| [`08_sends.ts`](src/08_sends.ts)             | Transfers: a send that is delivered only if the debit commits |

## Part 3 · An assistant

| Lesson                     | You learn                                                                                            |
| -------------------------- | ---------------------------------------------------------------------------------------------------- |
| [`09_pi.ts`](src/09_pi.ts) | pi on a session object with `withPi`: a conversation that survives a crash, and stops when cancelled |

## Tips

- Restate's UI, at <http://localhost:9070>, shows every request and what it
  did, including the retries of lesson 06.
- A request that fails keeps being retried after you move on, against
  whatever lesson serves port 9080 then. Cancel it in the UI if it gets in
  the way.
- To start over with empty wallets, stop Restate and delete the
  `restate-data` directory it created.

## Next

- [`@restatedev/sessions`](../sessions/README.md) covers everything the
  lessons use, in full, and [`@restatedev/ai`](../ai/README.md) the
  framework integrations, pi's among them.
- [The examples](../examples/README.md) put LangGraph and OpenCode on a
  session object the same way.
