/**
 * docs/sessions/views.md: a view that reads a key's progress while a
 * handler of the same key writes it.
 *
 *   node docs/views.ts
 */
import * as restate from '@restatedev/sessions';

// #region load
async function load(ctx: restate.SessionContext, lines: string[]) {
  for (const [n, text] of lines.entries()) {
    // Each statement commits on its own, so a view that starts later sees the lines so far.
    await ctx.db.execute('INSERT OR IGNORE INTO lines (n, text) VALUES (?, ?)', [n, text]);
  }
  return lines.length;
}
// #endregion

// #region progress
async function progress(ctx: restate.ViewContext) {
  // The database as committed when this view's invocation started.
  const row = await ctx.db.get<{ done: number }>('SELECT count(*) AS done FROM lines');
  return row?.done ?? 0;
}
// #endregion

// #region object
const imports = restate.sessionObject({
  name: 'imports',
  schema: ['CREATE TABLE lines (n INTEGER PRIMARY KEY, text TEXT NOT NULL)'],
  handlers: { load },
  views: { progress },
});
// #endregion

await restate.serve(imports);
