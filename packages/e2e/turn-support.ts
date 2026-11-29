// What the suites with turns against a real Restate server share (turns.ts,
// real-model.ts): Restate's admin `/query` and invocation actions, the
// ingress, waits on a condition with a deadline that says what was awaited,
// and checks printed one line each.
import assert from 'node:assert/strict';
import { connect } from 'node:net';

export const ADMIN = 'http://127.0.0.1:9070';
export const INGRESS = 'http://127.0.0.1:8080';
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Refuse to run against a Restate server left running: it would serve this run its state. */
export async function refuseRunningServer() {
  if (
    await fetch(`${ADMIN}/health`).then(
      () => true,
      () => false,
    )
  ) {
    throw new Error(`a Restate server already listens at ${ADMIN}; stop it first`);
  }
}

/** Wait until Restate answers its health check, within 60 s. */
export async function healthy() {
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; await sleep(200)) {
    if (
      await fetch(`${ADMIN}/health`).then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
  }
  throw new Error('restate-server did not start within 60 s');
}

/** Wait until something listens on `port`, within 60 s. */
export async function listens(port: number, what: string) {
  for (const deadline = Date.now() + 60_000; !(await listening(port)); await sleep(100)) {
    if (Date.now() > deadline) throw new Error(`${what} did not listen on ${port} within 60 s`);
  }
}

/** Whether something listens on `port`. */
const listening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => (socket.destroy(), resolve(true)));
    socket.once('error', () => resolve(false));
  });

export async function query<T>(sql: string): Promise<T[]> {
  const r = await fetch(`${ADMIN}/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ query: sql }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw new Error(`query: ${r.status} ${await r.text()}`);
  return ((await r.json()) as { rows: T[] }).rows;
}

export interface Invocation {
  id: string;
  status: string;
  completion_result: string | null;
  completion_failure: string | null;
}
const COLUMNS = 'id, status, completion_result, completion_failure';

/** The invocations of `service`'s `handler` on `key`, oldest first. */
export const invocations = (service: string, key: string, handler = 'chat') =>
  query<Invocation>(
    `SELECT ${COLUMNS} FROM sys_invocation WHERE target_service_name = '${service}' AND target_service_key = '${key}' AND target_handler_name = '${handler}' ORDER BY created_at`,
  );
export const invocation = async (id: string) =>
  (await query<Invocation>(`SELECT ${COLUMNS} FROM sys_invocation WHERE id = '${id}'`))[0];

/**
 * Poll `probe` until it gives a value (not undefined or false), or fail after
 * `ms` saying what was awaited and what was seen last. A probe that throws
 * counts as no value (Restate restarting, say).
 */
export async function until<T>(what: string, ms: number, probe: () => Promise<T | undefined | false>): Promise<T> {
  const deadline = Date.now() + ms;
  let last = '';
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined && value !== false) return value;
      last = '';
    } catch (e) {
      last = (e as Error).message;
    }
    if (Date.now() > deadline) throw new Error(`waited ${ms / 1000} s for ${what}${last ? ` (last: ${last})` : ''}`);
    await sleep(100);
  }
}

export interface Reply {
  status: number;
  text: string;
}

/** POST `body` to the ingress at `path`, within `ms`: the status and text, or status 0 and the error's message. */
export async function post(path: string, body: unknown, ms: number): Promise<Reply> {
  try {
    const r = await fetch(`${INGRESS}/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms),
    });
    return { status: r.status, text: await r.text() };
  } catch (e) {
    return { status: 0, text: (e as Error).message };
  }
}

/** Wait until the invocation `id` has completed, within `ms`. */
export const ended = (id: string, ms: number, what = `the invocation ${id} to complete`) =>
  until(what, ms, async () => {
    const row = await invocation(id);
    return row?.status === 'completed' ? row : undefined;
  });

/** Cancel or kill the invocation `id` through the admin API. */
export async function admin(id: string, action: 'cancel' | 'kill') {
  const r = await fetch(`${ADMIN}/invocations/${id}/${action}`, {
    method: 'PATCH',
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(r.ok, `${action} ${id}: ${r.status} ${await r.text()}`);
}

/** Whether `row` ended as Restate's cancellation ends an invocation: `[409] Cancelled`. */
export const cancelledFailure = (row: Invocation | undefined) =>
  row?.completion_result === 'failure' &&
  /409/.test(row.completion_failure ?? '') &&
  /cancel/i.test(row.completion_failure ?? '');

/** The checks' outcome: those that failed, and how many passed. */
export const outcome = { failures: [] as string[], passed: 0 };

/**
 * One check, printed as one line: `ok   [ids] name` or `FAIL [ids] name: what
 * was seen`. `label` is `[ids] name` as one string literal where the check is
 * written, so that packages/ai/test/semantics.test.ts reads its ids (the
 * docs/semantics.md ids it shows) from the source. `finding` marks a check
 * that fails because the code does something else than docs/semantics.md
 * says: it is left failing as written, and its failure says so.
 */
export async function check(label: string, body: () => Promise<void>, finding?: string) {
  try {
    await body();
    outcome.passed++;
    console.log(`ok   ${label}`);
  } catch (e) {
    const marked = finding ? `${label} [FINDING: the code differs from docs/semantics.md: ${finding}]` : label;
    outcome.failures.push(marked);
    console.log(`FAIL ${marked}: ${(e as Error).message}`);
  }
}

/** `label` (`[ids] name`) of a check of `who`: `[ids] who: name`. */
export const labelled = (who: string, label: string) => label.replace(/^(\[[^\]]*\])\s*/, `$1 ${who}: `);
