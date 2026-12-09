// `__query`, the hidden handler of every session object: one SQL statement on
// a key's database, for Restate's UI and CLI. It is in no discovery manifest,
// so only the runtime calls it: its admin API has the leader of the key's
// partition run it as a view, which is not an invocation. It reads what is
// committed, and a write fails (`PRAGMA query_only`), as in any view.
import { TerminalError } from '@restatedev/restate-sdk';
import { SqlError, type SqlParam, type SqlValue } from './database.ts';
import type { Attempt } from './session.ts';

/** The name of the handler. Restate's runtime calls it by this name. */
export const QUERY_HANDLER = '__query';

/** The most rows a query returns, unless its input asks for fewer. */
export const MAX_QUERY_ROWS = 1000;

/** The input of `__query`. */
export interface QueryInput {
  /** One SQL statement. */
  sql: string;
  params?: SqlParam[];
  /** The key's database of this name (`database(ctx.db, name)`), else the object database. */
  database?: string;
  /** At most {@link MAX_QUERY_ROWS}. */
  maxRows?: number;
}

/** A value as JSON: an integer past 2^53 as `{ "$bigint": "…" }`, a blob as `{ "$blob": "<base64>" }`. */
export type QueryValue = null | number | string | { $bigint: string } | { $blob: string };

/** What `__query` returns: the columns in order, and the rows, each in column order. */
export interface QueryOutput {
  columns: string[];
  rows: QueryValue[][];
  /** The statement had more rows than these. */
  truncated: boolean;
}

function fail(why: string): never {
  throw new TerminalError(`__query: ${why}`, { errorCode: 400 });
}

function inputOf(input: unknown): QueryInput {
  if (typeof input !== 'object' || input === null) return fail('the input is { sql, params?, database?, maxRows? }');
  const { sql, params, database, maxRows } = input as Record<string, unknown>;
  if (typeof sql !== 'string' || sql.trim() === '') return fail('sql is an SQL statement');
  if (params !== undefined && !Array.isArray(params)) return fail('params is an array');
  if (database !== undefined && typeof database !== 'string') return fail('database is a database name');
  if (maxRows !== undefined && !(Number.isInteger(maxRows) && (maxRows as number) > 0)) {
    return fail('maxRows is a positive integer');
  }
  return {
    sql,
    ...(params !== undefined ? { params: params as SqlParam[] } : {}),
    ...(database !== undefined ? { database } : {}),
    ...(maxRows !== undefined ? { maxRows: maxRows as number } : {}),
  };
}

function valueOf(value: SqlValue): QueryValue {
  if (typeof value === 'bigint') return { $bigint: value.toString() };
  if (value instanceof Uint8Array) return { $blob: Buffer.from(value).toString('base64') };
  return value;
}

/** Run `__query` with `input` on the attempt's databases. */
export async function runQuery(session: Attempt, input: unknown): Promise<QueryOutput> {
  const { sql, params, database, maxRows } = inputOf(input);
  const limit = Math.min(maxRows ?? MAX_QUERY_ROWS, MAX_QUERY_ROWS);
  let result;
  try {
    result = await session.queryColumns(sql, params, database);
  } catch (error) {
    // Rejected SQL (a write included) is the query's fault, not the object's.
    if (error instanceof TerminalError && error.cause instanceof SqlError) {
      throw new TerminalError(error.message, { errorCode: 400 });
    }
    throw error;
  }
  return {
    columns: result.columns,
    rows: result.rows.slice(0, limit).map((row) => row.map(valueOf)),
    truncated: result.rows.length > limit,
  };
}
