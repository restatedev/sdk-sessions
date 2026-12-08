import * as restate from '@restatedev/sessions';

const notes = restate.sessionObject({
  name: 'notes',
  schema: ['CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT NOT NULL)'],
  handlers: {
    add: async (ctx, text: string) => {
      await ctx.db.execute('INSERT OR IGNORE INTO notes (id, text) VALUES (?, ?)', [ctx.request.id, text]);
    },
  },
  views: {
    list: (ctx) => ctx.db.query<{ text: string }>('SELECT text FROM notes ORDER BY rowid'),
  },
});

await restate.serve(notes);
