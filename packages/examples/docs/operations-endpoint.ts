/**
 * docs/applications/operations.md: a session object on an endpoint of your own,
 * here the SDK's, on another port.
 *
 *   node docs/operations-endpoint.ts
 */
import * as restate from '@restatedev/sessions';

const counter = restate.sessionObject({
  name: 'counter',
  schema: ['CREATE TABLE adds (id TEXT PRIMARY KEY, n INTEGER NOT NULL)'],
  handlers: {
    add: async (ctx, by: number) => {
      await ctx.db.execute('INSERT OR IGNORE INTO adds (id, n) VALUES (?, ?)', [ctx.request.id, by]);
    },
  },
});

// #region endpoint
const endpoint = restate.endpoint();
for (const service of restate.served([counter])) endpoint.bind(service);
await endpoint.listen(9081);
// #endregion
