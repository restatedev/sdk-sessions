// What the e2e tests do with the server of `global-setup.ts`: serve services
// in this process and register them, call them through the ingress, drive
// invocations through the admin API, and read their attempt record.
import * as http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { inject } from 'vitest';
import * as restate from '@restatedev/sessions';

export const server = inject('restate');
/** Why the tests are skipped, if they are: `describe.skipIf(skip)`. */
export const skip = 'skip' in server ? server.skip : undefined;
const live = () => {
  if ('skip' in server) throw new Error(server.skip);
  return server;
};
export const inactivityMs = () => live().inactivityMs;

/**
 * How the container reaches a server of this process. Podman names the host
 * `host.containers.internal`; Docker takes `host.docker.internal`, which the
 * setup maps to the host gateway.
 */
const HOSTS = ['host.containers.internal', 'host.docker.internal'];

type Bindable = Parameters<ReturnType<typeof restate.endpoint>['bind']>[0];

/**
 * Serves `services` on an HTTP/2 server of this process and registers it, at
 * `prefix` if given. Returns the server's port and a way to close it.
 */
export async function serve(
  services: Bindable[],
  options: { prefix?: string; identityKey?: string } = {},
): Promise<{ port: number; uri: string; close: () => Promise<void> }> {
  let endpoint = restate.endpoint();
  if (options.identityKey !== undefined) endpoint = endpoint.withIdentityV1(options.identityKey);
  for (const s of services) endpoint = endpoint.bind(s);
  // A deployment registered at a prefix is called at `<prefix>/invoke/…`,
  // `<prefix>/discover`: the endpoint is not told of the prefix, it finds it.
  const h2 = http2.createServer(endpoint.handler());
  // Restate keeps its connections open: closing the server destroys them.
  const sessions = new Set<http2.ServerHttp2Session>();
  h2.on('session', (session) => {
    sessions.add(session);
    session.on('close', () => sessions.delete(session));
  });
  await new Promise<void>((resolve) => h2.listen(0, '0.0.0.0', resolve));
  const port = (h2.address() as AddressInfo).port;
  const close = () =>
    new Promise<void>((resolve) => {
      h2.close(() => resolve());
      for (const session of sessions) session.destroy();
    });
  const failures: string[] = [];
  for (const host of HOSTS) {
    const uri = `http://${host}:${port}${options.prefix ?? ''}`;
    const r = await fetch(`${live().admin}/deployments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uri, force: true }),
    });
    if (r.ok) return { port, uri, close };
    failures.push(`${uri}: ${r.status} ${await r.text()}`);
  }
  await close();
  throw new Error(`the server could not register this process's services:\n${failures.join('\n')}`);
}

export interface Answer {
  status: number;
  body: unknown;
  text: string;
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/** A request-response call through the ingress: `Service/key/handler`. */
export async function call(path: string, input: unknown = null, headers: Record<string, string> = {}): Promise<Answer> {
  const r = await fetch(`${live().ingress}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(input),
  });
  const text = await r.text();
  return { status: r.status, body: parse(text), text };
}

/** A one-way call through the ingress: its invocation id. */
export async function send(path: string, input: unknown = null): Promise<string> {
  const r = await fetch(`${live().ingress}/${path}/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!r.ok) throw new Error(`send ${path}: ${r.status} ${await r.text()}`);
  return ((await r.json()) as { invocationId: string }).invocationId;
}

/** Waits for invocation `id` to end, and answers what it ended with. */
export async function attach(id: string): Promise<Answer> {
  const r = await fetch(`${live().ingress}/restate/invocation/${id}/attach`);
  const text = await r.text();
  return { status: r.status, body: parse(text), text };
}

/** An admin action on an invocation: `cancel`, `kill`, `pause`, `resume`. */
export async function admin(id: string, action: 'cancel' | 'kill' | 'pause' | 'resume'): Promise<void> {
  const r = await fetch(`${live().admin}/invocations/${id}/${action}`, { method: 'PATCH' });
  if (!r.ok) throw new Error(`${action} ${id}: ${r.status} ${await r.text()}`);
}

/** Sends the signal `name` to invocation `id`, carrying `value`. */
export async function signal(id: string, name: string, value: unknown): Promise<void> {
  const r = await fetch(`${live().admin}/invocations/${id}/signals/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  });
  if (!r.ok) throw new Error(`signal ${name} to ${id}: ${r.status} ${await r.text()}`);
}

/** Resolves awakeable `id` with `value`, through the ingress. */
export async function resolveAwakeable(id: string, value: unknown): Promise<void> {
  const r = await fetch(`${live().ingress}/restate/awakeables/${id}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  });
  if (!r.ok) throw new Error(`resolve ${id}: ${r.status} ${await r.text()}`);
}

/** Rows of a SQL query of the admin API. */
export async function query<T>(sql: string): Promise<T[]> {
  const r = await fetch(`${live().admin}/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ query: sql }),
  });
  if (!r.ok) throw new Error(`query: ${r.status} ${await r.text()}`);
  return ((await r.json()) as { rows: T[] }).rows;
}

/** An event of an attempt record (`sys_journal_events`), as JSON. */
export type Event = { ty: string } & Record<string, unknown>;

/** The attempt record of invocation `id`, in order. */
export async function events(id: string): Promise<Event[]> {
  const rows = await query<{ event_json: string }>(
    `SELECT event_json FROM sys_journal_events WHERE id = '${id}' ORDER BY lsn`,
  );
  return rows.map((r) => JSON.parse(r.event_json) as Event);
}

/** How each attempt of `id` ended, in order: `returned`, `suspended`, `restarted`, … */
export async function outcomes(id: string): Promise<string[]> {
  return (await events(id)).filter((e) => e.ty === 'AttemptEnded').map((e) => (e.outcome as { kind: string }).kind);
}

/** Why each attempt of `id` started, in order. */
export async function causes(id: string): Promise<unknown[]> {
  return (await events(id)).filter((e) => e.ty === 'AttemptStarted').map((e) => e.cause);
}

/** The invocations `id` made (calls and sends), as Restate keeps them. */
export async function callees(
  id: string,
): Promise<
  { id: string; target: string; idempotency_key: string | null; status: string; completion_failure: string | null }[]
> {
  return query(
    `SELECT id, target, idempotency_key, status, completion_failure FROM sys_invocation WHERE invoked_by_id = '${id}' ORDER BY created_at`,
  );
}

/** Polls `check` until it is true, or fails with `what` after `ms`. */
export async function until(what: string, check: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  for (const deadline = Date.now() + ms; ; await sleep(100)) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
  }
}

/** The invocation id of the latest invocation of `Service/handler` on `key`. */
export async function invocationOf(service: string, key: string, handler: string): Promise<string> {
  let id: string | undefined;
  await until(`an invocation of ${service}/${key}/${handler}`, async () => {
    const rows = await query<{ id: string }>(
      `SELECT id FROM sys_invocation WHERE target_service_name = '${service}' AND target_service_key = '${key}' AND target_handler_name = '${handler}' ORDER BY created_at DESC LIMIT 1`,
    );
    id = rows[0]?.id;
    return id !== undefined;
  });
  return id!;
}

/**
 * Gates held by the test: a handler of this process waits on `gate(name)`,
 * the test opens it with `open(name)`. In-process only: a handler that waits
 * here waits outside Restate.
 */
const gates = new Map<string, PromiseWithResolvers<void>>();
const gateOf = (name: string) => {
  let g = gates.get(name);
  if (g === undefined) {
    g = Promise.withResolvers<void>();
    gates.set(name, g);
  }
  return g;
};
export const gate = (name: string): Promise<void> => gateOf(name).promise;
export const open = (name: string): void => gateOf(name).resolve();
export const isWaiting = (name: string): boolean => gates.has(name);

/**
 * Awakeables of callees held by the test, by a name of the test's: a callee
 * registers its awakeable's id here, the test resolves it through Restate.
 */
export const held = new Map<string, string>();
