/**
 * docs/sessions/long-work.md: work that outlasts Restate's inactivity
 * timeout, and a wait on Restate that may suspend inside it.
 *
 *   node docs/long-work.ts
 */
import { setTimeout } from 'node:timers/promises';
import * as restate from '@restatedev/sessions';

/** Work of the handler's own that takes 90 seconds, longer than Restate's default inactivity timeout. */
async function slowSummary(text: string, signal?: AbortSignal) {
  await setTimeout(90_000, undefined, { signal });
  return text.slice(0, 100);
}

const shop = restate.service({
  name: 'shop',
  handlers: {
    place: async (_ctx: restate.Context, draft: string) => `placed: ${draft}`,
  },
});

// #region working
async function summarize(ctx: restate.SessionContext, text: string) {
  // Kept alive while it runs. It gets no signal, and runs to its end.
  const summary = await ctx.working(() => slowSummary(text));
  await ctx.db.execute('INSERT OR IGNORE INTO summaries (id, text) VALUES (?, ?)', [ctx.request.id, summary]);
  return summary;
}
// #endregion

// #region stoppable
async function ask(ctx: restate.SessionContext, prompt: string) {
  // Kept alive, and aborted at a cancellation or when the attempt ends.
  return ctx.stoppable(async (signal) => {
    const response = await fetch('https://model.example/v1/answer', { method: 'POST', body: prompt, signal });
    return response.text();
  });
}
// #endregion

// #region suspendable
async function order(ctx: restate.SessionContext, prompt: string) {
  return ctx.stoppable(async (signal) => {
    // Work of its own: kept alive, and stopped by the signal.
    const draft = await slowSummary(prompt, signal);
    // Only a wait on Restate: the invocation may suspend on it.
    const options = { idempotencyKey: `${ctx.request.id}:place` };
    return ctx.suspendable(() => ctx.rpc(shop, options).place(draft));
  });
}
// #endregion

const assistant = restate.sessionObject({
  name: 'assistant',
  schema: ['CREATE TABLE summaries (id TEXT PRIMARY KEY, text TEXT NOT NULL)'],
  handlers: { summarize, ask, order },
});

await restate.serve(assistant, shop);
