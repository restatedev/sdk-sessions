/**
 * docs/sessions/retries.md: handlers that are safe to run again from their
 * first line.
 *
 *   node docs/retries.ts
 */
import * as restate from '@restatedev/sessions';

/** A journaled service of the SDK, which the session object calls. */
const rewards = restate.service({
  name: 'rewards',
  handlers: {
    issue: async (ctx: restate.Context, reward: string) => `${reward}:${ctx.rand.uuidv4()}`,
  },
});

// #region award
async function award(ctx: restate.SessionContext, points: number) {
  // The same on every attempt of this invocation, and different in the next invocation.
  const id = ctx.request.id;
  await ctx.db.execute('INSERT OR IGNORE INTO awards (id, points) VALUES (?, ?)', [id, points]);
  const row = await ctx.db.get<{ total: number }>('SELECT coalesce(sum(points), 0) AS total FROM awards');
  return row?.total ?? 0;
}
// #endregion

// #region redeem
async function redeem(ctx: restate.SessionContext, reward: string) {
  // A retry makes the call again. With this key, it reaches the first attempt's call and gets its result.
  const code = await ctx.rpc(rewards, { idempotencyKey: `${ctx.request.id}:issue` }).issue(reward);
  await ctx.db.execute('INSERT OR IGNORE INTO redeemed (id, code) VALUES (?, ?)', [ctx.request.id, code]);
  return code;
}
// #endregion

const points = restate.sessionObject({
  name: 'points',
  schema: [
    'CREATE TABLE awards (id TEXT PRIMARY KEY, points INTEGER NOT NULL)',
    'CREATE TABLE redeemed (id TEXT PRIMARY KEY, code TEXT NOT NULL)',
  ],
  handlers: { award, redeem },
});

await restate.serve(points, rewards);
