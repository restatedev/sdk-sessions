/**
 * docs/start/first-session.md: a session object that keeps notes per key.
 *
 *   node docs/getting-started.ts
 */
// #region program
import * as restate from '@restatedev/sessions';

const notes = restate.sessionObject({
  name: 'notes',
  schema: ['CREATE TABLE notes (text TEXT NOT NULL)'],
  handlers: {
    add: async (ctx, text: string) => {
      await ctx.db.execute('INSERT INTO notes (text) VALUES (?)', [text]);
    },
  },
  views: {
    list: async (ctx) => {
      const rows = await ctx.db.query<{ text: string }>('SELECT text FROM notes ORDER BY rowid');
      return rows.map((row) => row.text);
    },
  },
});

await restate.serve(notes);
// #endregion
