/**
 * docs/applications/testing.md: the session object that testing.test.ts tests.
 * It is exported and not served, so that a test can import it.
 */
import * as restate from '@restatedev/sessions';

// #region object
export const points = restate.sessionObject({
  name: 'points',
  schema: ['CREATE TABLE awards (id TEXT PRIMARY KEY, points INTEGER NOT NULL)'],
  handlers: {
    award: async (ctx, amount: number) => {
      await ctx.db.execute('INSERT OR IGNORE INTO awards (id, points) VALUES (?, ?)', [ctx.request.id, amount]);
      const row = await ctx.db.get<{ total: number }>('SELECT sum(points) AS total FROM awards');
      return row?.total ?? 0;
    },
  },
});
// #endregion
