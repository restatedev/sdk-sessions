// `__query`, the hidden handler Restate's UI queries a key's database with:
// one statement on what is committed, refused if it writes, and in no
// manifest.
import { describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { database, invoke } from '@restatedev/sessions/internal';
import { fakeHost } from './support.ts';

const notes = restate.sessionObject({
  name: 'query-notes',
  schema: ['CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT, data BLOB)'],
  handlers: {
    add: async (ctx, { id, text }: { id: number; text: string }) => {
      await ctx.db.execute('INSERT INTO notes (id, text, data) VALUES (?, ?, ?)', [id, text, new Uint8Array([1, 2])]);
    },
    other: async (ctx) => {
      await database(ctx.db, 'side').execute('CREATE TABLE IF NOT EXISTS t (n INTEGER); INSERT INTO t VALUES (7)');
    },
  },
});

async function seeded() {
  const map = new Map<string, Uint8Array>();
  const host = (id: string) => fakeHost({ map, service: 'query-notes', key: 'alice', id });
  await invoke(notes, 'add', host('a1'), { id: 1, text: 'one' });
  await invoke(notes, 'add', host('a2'), { id: 2, text: 'two' });
  return { query: (input: unknown) => invoke(notes, '__query', host('q'), input) };
}

describe('__query', () => {
  it('returns the columns and the rows of a statement, with values as JSON', async () => {
    const { query } = await seeded();
    expect(
      await query({
        sql: 'SELECT id, text, data, 9007199254740993 AS big FROM notes WHERE id >= ? ORDER BY id',
        params: [1],
      }),
    ).toEqual({
      columns: ['id', 'text', 'data', 'big'],
      rows: [
        [1, 'one', { $blob: 'AQI=' }, { $bigint: '9007199254740993' }],
        [2, 'two', { $blob: 'AQI=' }, { $bigint: '9007199254740993' }],
      ],
      truncated: false,
    });
  });

  it('caps the rows', async () => {
    const { query } = await seeded();
    expect(await query({ sql: 'SELECT id FROM notes ORDER BY id', maxRows: 1 })).toEqual({
      columns: ['id'],
      rows: [[1]],
      truncated: true,
    });
  });

  it('refuses a write, and bad input, as a 400', async () => {
    const { query } = await seeded();
    for (const input of [{ sql: 'DELETE FROM notes' }, { sql: 'SELECT nope FROM notes' }, { sql: '' }, 'SELECT 1']) {
      const error = await query(input).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(restate.TerminalError);
      expect((error as restate.TerminalError).code).toBe(400);
    }
    expect(((await query({ sql: 'SELECT count(*) AS n FROM notes' })) as { rows: unknown }).rows).toEqual([[2]]);
  });

  it("reads one of the key's other databases", async () => {
    const map = new Map<string, Uint8Array>();
    const host = (id: string) => fakeHost({ map, service: 'query-notes', key: 'bob', id });
    await invoke(notes, 'other', host('o1'));
    expect(await invoke(notes, '__query', host('q'), { sql: 'SELECT n FROM t', database: 'side' })).toEqual({
      columns: ['n'],
      rows: [[7]],
      truncated: false,
    });
  });

  it('is in no manifest, and is no name for a handler', () => {
    expect(Object.keys((notes as unknown as { object: Record<string, unknown> }).object)).not.toContain('__query');
    expect(() => restate.sessionObject({ name: 'bad', views: { __query: async () => 1 } })).toThrow(
      /__query is the name/,
    );
  });
});
