// Session objects on Restate: the state of each key is a SQL database. Handlers
// run one at a time per key, and views run beside them. Each gets a context
// with the key, the request, the database and calls.
import * as restate from '@restatedev/restate-sdk';
import {
  type Duration,
  millisOrDurationToMillis,
  type Serde,
  type VirtualObjectDefinition,
} from '@restatedev/restate-sdk-core';
import { type Rpc, rpcOf, type Send, sendOf } from './calls.ts';
import type { DatabaseReader, Stoppable, Suspendable, Working } from './database.ts';
import { ensureOf, ensuring, Schema, type Step } from './schema.ts';
import { patchEndpoint } from './endpoint.ts';
import { type AttemptDriver, quiet } from './driver.ts';
import type { AttemptHost } from './host.ts';
import { Link } from './link.ts';
import { type Database, Attempt, type ObjectConfig } from './session.ts';
import type { Scope } from './stop.ts';
import { QUERY_HANDLER, runQuery } from './query.ts';

/** A session object's request: the SDK's, with the number of the attempt, from 1. */
export type SessionRequest = restate.Request & { readonly attempt: number };

/**
 * The context of a session object's handler. A handler runs in attempts.
 * Restate starts a new attempt after a crash, a retryable error or a
 * shutdown of the attempt. Each attempt runs the handler from its first
 * line and finds what earlier attempts committed. Operations can be awaited together
 * (`Promise.all`, `Promise.race`).
 */
export interface SessionContext {
  /** The key of this session object. */
  readonly key: string;
  /** The request: id (the same on every attempt), headers, target, the attempt's number and `attemptCompletedSignal`. */
  readonly request: SessionRequest;
  /**
   * The key's database. Each statement outside a transaction is its own
   * commit, and `db.transaction` groups several. A commit is durable when
   * its promise resolves. Calls run one at a time, in call order.
   */
  readonly db: Database;
  /** Calls, typed (`ctx.rpc(object, key).handler(input)`) or literal. */
  readonly rpc: Rpc;
  /** Sends, made immediately. A transaction's sends (`tx.send`) are made when it commits. */
  readonly send: Send;
  /** Cancel an invocation by its id: see {@link Cancel}. */
  readonly cancel: Cancel;
  /**
   * Run `fn` and keep the attempt alive while it runs: for work outside
   * Restate that may outlast Restate's inactivity timeout (a minute by
   * default), such as a model request.
   *
   *   const reply = await ctx.working(() => model.generate(prompt));
   *
   * The work runs to its end. A cancellation reaches the handler as a
   * `CancelledError`: pending `ctx.rpc` results reject with it, or else the
   * next database call or `ctx.rpc` fails with it, before anything is
   * written or sent. `ctx.send` never fails with it. To stop the work
   * itself, use {@link stoppable}.
   *
   * Outside `working`, Restate shuts down an attempt it hears nothing from
   * for that timeout. The attempt suspends on the calls it waits for, and a
   * new attempt runs the handler from the start when one answers (or
   * immediately, if it waits for none). So a wait of days holds no process,
   * and work cut off this way is done again.
   *
   * Inside `working`, the attempt sends a heartbeat whenever it has been
   * silent for a third of the handler's inactivity timeout (20 seconds for
   * the default minute; `RESTATE_SESSIONS_HEARTBEAT`, in milliseconds,
   * overrides it), whatever it waits for.
   * Keep a long wait on Restate (a call, a signal) out of it, or wrap it in
   * {@link suspendable}. Database calls keep the attempt alive by themselves.
   */
  readonly working: Working;
  /**
   * {@link working}, with a signal that stops the work:
   *
   *   const reply = await ctx.stoppable((signal) => model.generate(prompt, { signal }));
   *
   * The signal aborts with the `CancelledError` when Restate cancels the
   * invocation, or with the error that ended the attempt if that comes
   * first. It aborts only once: after a cancellation,
   * `request.attemptCompletedSignal` tells when the attempt ends. A scope
   * opened after either event gets an aborted signal.
   *
   * A cancellation that arrives while a scope is open, or is still owed when
   * one opens, goes to the work through the signal, and not to the next
   * database call or `ctx.rpc`. So the database calls the work makes as it
   * stops are stored.
   *
   * Once a cancellation reaches the handler (through this signal or a failed
   * call), a handler that then fails ends the invocation as cancelled,
   * whatever it threw. One that returns answers it. With
   * `explicitCancellation`, the signal aborts and nothing else happens: the
   * handler decides how it ends.
   */
  readonly stoppable: Stoppable;
  /**
   * Run `fn` while the {@link working} and {@link stoppable} scopes around
   * the call (at any depth) do not keep the attempt alive, until `fn`
   * settles: for a wait on Restate inside kept-alive work, such as a
   * framework tool that calls another service.
   *
   *   await ctx.working(async () => {
   *     const order = await model.generate(prompt);
   *     return ctx.suspendable(() => ctx.rpc(shop, 'main', { idempotencyKey: ctx.request.id }).place(order));
   *   });
   *
   * If no other scope keeps the attempt alive, Restate may suspend it on
   * what it waits for, and run the handler again from its first line when
   * that answers. The work before the `suspendable` is done again, and a
   * call inside it needs an idempotency key to reach the same invocation.
   * Other work in the same scope, running meanwhile, is not kept alive
   * either. A scope opened inside `fn` (a `ctx.working`, a database call)
   * still keeps the attempt alive. Outside any scope, `fn` just runs.
   * Cancellation is unchanged: a call result inside it rejects with the
   * cancellation, and a `stoppable` scope around it gets its signal.
   */
  readonly suspendable: Suspendable;
  /**
   * Run `fn` inside a span `name`, shown in Restate's UI: the calls and sends
   * it makes, and the commits of its statements and transactions (on `ctx.db`
   * or a database beside it), are nested under it. It ends with `fn`, with its
   * failure if it throws. On an attempt not served by Restate (a test's), just
   * `fn`. A `db.transaction` or a statement (`ctx.db.execute`) opens no span
   * of its own: its commit is inside the span it runs in, if any. To show a
   * transaction as a span, wrap it:
   *
   *   await ctx.span('save', () => ctx.db.transaction(async (tx) => { … }));
   */
  span<T>(name: string, fn: () => Promise<T>): Promise<T>;
  /**
   * What belongs to this invocation alone: its storage, and the signals it
   * received; called with another invocation's id, a reference to send that
   * invocation signals. Values and payloads are JSON, whatever the handler's
   * `serde`. On an attempt not served by Restate (a test's), each call throws
   * a `TerminalError`.
   *
   *   await ctx.invocation(invocationId).signal('approval').resolve(true);
   */
  readonly invocation: Invocation;
}

export interface Invocation {
  /** Another invocation, by its id (`inv_…`), to send signals to. */
  (invocationId: string): InvocationReference;
  /**
   * Every attempt of the invocation finds it, no other invocation does, and
   * it ends with the invocation. `get` is `null` for a key never set or
   * cleared; `keys` lists the keys that have a value.
   */
  readonly storage: {
    get<T>(key: string): Promise<T | null>;
    set(key: string, value: unknown): void;
    clear(key: string): void;
    keys(): Promise<string[]>;
  };
  /**
   * The signals named `name` this invocation received, in arrival order,
   * from 0, never consumed. Restate's admin API sends one:
   * `POST /invocations/<id>/signals/<name>`.
   */
  signal<T = unknown>(name: string): SignalReceiver<T>;
}

interface SignalReceiver<T> {
  /**
   * The signal at `index`: its payload, or a rejection with the
   * `TerminalError` it carries. A wait on Restate, as a `ctx.rpc` is. The
   * receiver keeps no position: every call is a new read.
   */
  readAt(index: number): Promise<T>;
}

interface InvocationReference {
  signal<T = unknown>(name: string): SignalReference<T>;
}

/**
 * Each resolves once Restate applied the send: the signal is on its way to
 * the invocation, which keeps it. An id that is not an invocation id rejects
 * with a `TerminalError` (400), and nothing is sent.
 */
interface SignalReference<T> {
  resolve(payload?: T): Promise<void>;
  /** A string is the message of a `TerminalError` of code 500. */
  reject(reason: string | restate.TerminalError): Promise<void>;
}

/**
 * The context of a session object's view. A view runs beside the handlers
 * and reads the database as committed when its invocation started, whatever
 * the handlers commit meanwhile. It writes and sends nothing, but it can
 * cancel an invocation, such as a handler of the same object (a Stop button).
 */
export interface ViewContext {
  readonly key: string;
  readonly request: SessionRequest;
  readonly db: DatabaseReader;
  readonly rpc: Rpc;
  readonly cancel: Cancel;
}

/**
 * Cancel the invocation `invocationId` (such as `inv_1f…`), as the Restate
 * admin API does. The cancel is sent immediately and is not awaited.
 * Cancelling an invocation that already ended does nothing, so a retry that
 * cancels it again is harmless. An `invocationId` that is not an invocation
 * id throws a `TerminalError` (400): nothing is sent, and the handler may
 * catch it and go on.
 *
 *   ctx.cancel(turn.invocationId);
 */
export type Cancel = (invocationId: string) => void;

// oxlint-disable-next-line typescript/no-explicit-any
type Fn<C> = (ctx: C, input: any) => Promise<unknown>;

/** The SDK handler options (`input`, `output`, `description`, `ingressPrivate`, ...). */
// oxlint-disable-next-line typescript/no-explicit-any
export type HandlerOptions = restate.ObjectHandlerOpts<any, any>;

/** A handler or a view: a function, or `{ handler, ...options }`. */
export type Entry<C> = Fn<C> | ({ handler: Fn<C> } & HandlerOptions);

/** Each entry's function, as clients see it. Unknown when the entries are not inferred. */
type Functions<H> = string extends keyof H ? unknown : { [K in keyof H]: H[K] extends { handler: infer F } ? F : H[K] };

/** The state key of the database head, the first read of an open (`HEAD_KEY` in shared-core `src/state/format.rs`). */
export const HEAD_KEY = 'v22/head';

/** Preload only the database head: tail and pack keys change with each flush. */
export const sqlOptions = { state: { preload: [HEAD_KEY] } } satisfies restate.ObjectOptions;

/**
 * Marks a session object's handlers for discovery: they are on the explicit
 * recovery protocol (`protocolFamily` in manifest v6, endpoint.ts). The
 * database's actions are recorded as nothing, so Restate's UI shows none of
 * its pages.
 */
export const PROTOCOL_FAMILY = 'EXPLICIT_RECOVERY';

interface ObjectState {
  readonly config: ObjectConfig;
}

interface HandlerEntry {
  fn: Fn<never>;
  view: boolean;
  /** `__query` (query.ts): a view that runs the SQL of its input, with no function of the object's. */
  query?: true;
  /** The entry's own SDK options (`{ handler, ...options }`), and its object's. */
  options: HandlerOptions;
  objectOptions: restate.ObjectOptions | undefined;
  object: ObjectState;
}

/**
 * What an attempt of an entry runs with: its options resolved as the SDK
 * resolves a handler's (`createExecutionOptions`, `registerHandlerIO` and
 * discovery in the SDK's `endpoint/components.js`), the handler's own first,
 * then its object's, then the endpoint's default service options.
 */
export interface ResolvedEntry {
  view: boolean;
  /** `explicitCancellation`. */
  explicit: boolean;
  /** `serde`: what `input` and `output` default to, and the typed clients' calls and sends. */
  defaultSerde: Serde<unknown>;
  inputSerde: Serde<unknown>;
  outputSerde: Serde<unknown>;
  /** Which errors end the invocation instead of being retried. */
  asTerminalError?: (error: unknown) => restate.TerminalError | undefined;
  /** The object's hooks (else the endpoint's default), then the handler's. */
  hooks: readonly restate.HooksProvider[];
  /** Restate's inactivity timeout, in milliseconds, as the handler, else its object, else the endpoint's defaults set it. */
  inactivityTimeoutMs?: number;
}

/**
 * What {@link serveSession} needs to run entry `name`, if `definition` is a
 * session object, on an endpoint whose default service options are
 * `defaults`.
 */
export function handlerEntry(
  definition: object,
  name: string,
  defaults: restate.DefaultServiceOptions = {},
): ResolvedEntry | undefined {
  const entry = OBJECT.of(definition)?.entries.get(name);
  return entry === undefined ? undefined : resolved(entry, defaults);
}

function resolved({ view, options: h, objectOptions }: HandlerEntry, defaults: restate.DefaultServiceOptions) {
  const o: restate.ObjectOptions = { ...defaults, ...objectOptions };
  const defaultSerde = (h.serde ?? o.serde ?? restate.serde.json) as Serde<unknown>;
  const asTerminalError = h.asTerminalError ?? o.asTerminalError;
  return {
    view,
    explicit: (h.explicitCancellation ?? o.explicitCancellation) === true,
    defaultSerde,
    inputSerde: (h.input as Serde<unknown> | undefined) ?? defaultSerde,
    outputSerde: (h.output as Serde<unknown> | undefined) ?? defaultSerde,
    ...(asTerminalError !== undefined ? { asTerminalError } : {}),
    hooks: [...(o.hooks ?? []), ...(h.hooks ?? [])],
    inactivityTimeoutMs: timeoutMs(h.inactivityTimeout ?? o.inactivityTimeout),
  } satisfies ResolvedEntry;
}

export const isSessionObject = (definition: object): boolean => OBJECT.of(definition) !== undefined;

const OBJECT = new Link<{ object: ObjectState; entries: Map<string, HandlerEntry> }>('a session object');

/** For tests that run attempts without Restate. */
export const configOf = (definition: object): ObjectConfig | undefined => OBJECT.of(definition)?.object.config;

/** The reads of `db`, keeping its `Schema.ensure` support. */
function readerOf(db: Database): DatabaseReader {
  const reader: DatabaseReader = {
    query: (sql, params) => db.query(sql, params),
    get: (sql, params) => db.get(sql, params),
    values: (sql, params) => db.values(sql, params),
  };
  const ensure = ensureOf(db);
  return Object.freeze(ensure ? ensuring(reader, ensure) : reader);
}

/** What {@link contextOf} takes beside its host and database. */
interface ContextOptions {
  /** The serde of a typed client's calls and sends to a handler that declares none: the `serde` option, JSON by default. */
  serde?: Serde<unknown>;
}

/** The context of a handler (or, with `view`, of a view) over `host`. Tests use it too. */
export function contextOf(host: AttemptHost, db: Database, options: { view: true } & ContextOptions): ViewContext;
export function contextOf(host: AttemptHost, db: Database, options?: { view?: false } & ContextOptions): SessionContext;
export function contextOf(
  host: AttemptHost,
  db: Database,
  { view = false, serde }: { view?: boolean } & ContextOptions = {},
): SessionContext | ViewContext {
  const { key, request, stop } = host;
  const rpc = rpcOf((call) => host.call(call), serde);
  // An id that is not one throws a TerminalError (400): the VM checks it as Restate parses it.
  const cancel: Cancel = (invocationId) => host.cancel(invocationId);
  if (view) return Object.freeze(HOST.on({ key, request, db: readerOf(db), rpc, cancel }, host));
  const context: SessionContext = {
    key,
    request,
    db,
    rpc,
    send: sendOf((send) => host.send(send), serde),
    cancel,
    working: (fn) => stop.working(fn),
    stoppable: (fn) => stop.stoppable(fn),
    suspendable: (fn) => stop.suspendable(fn),
    span: (name, fn) => (host.driver === undefined ? fn() : host.driver.inSpan(name, fn)),
    invocation: invocationOf(host),
  };
  return Object.freeze(HOST.on(context, host));
}

/** The VM's driver of the attempt over `host`. */
function driverOf(host: AttemptHost): AttemptDriver {
  if (host.driver === undefined) throw new restate.TerminalError('ctx.invocation needs an attempt served by Restate');
  return host.driver;
}

// The driver is looked up on each call: a test's host has none. A read is quiet, as the driver's are: the
// attempt's end rejects it, also when nothing awaits it.
function invocationOf(host: AttemptHost): Invocation {
  const { json } = restate.serde;
  const own: Pick<Invocation, 'storage' | 'signal'> = {
    storage: {
      get: <T>(key: string) =>
        quiet(
          driverOf(host)
            .stateGet(key)
            .then((bytes) => (bytes === null ? null : (json.deserialize(bytes) as T))),
        ),
      set: (key, value) => driverOf(host).stateSet(key, json.serialize(value)),
      clear: (key) => driverOf(host).stateClear(key),
      keys: () => driverOf(host).stateKeys(),
    },
    signal: <T>(name: string) => ({
      readAt: (index: number) =>
        quiet(
          driverOf(host)
            .signalRead(name, index)
            .then((bytes) => json.deserialize(bytes) as T),
        ),
    }),
  };
  return Object.assign((invocationId: string) => referenceTo(host, invocationId), own);
}

function referenceTo(host: AttemptHost, invocationId: string): InvocationReference {
  return {
    signal: (name) => ({
      resolve: (payload) => driverOf(host).signalSend(invocationId, name, restate.serde.json.serialize(payload)),
      reject: (reason) =>
        driverOf(host).signalSend(
          invocationId,
          name,
          typeof reason === 'string' ? new restate.TerminalError(reason) : reason,
        ),
    }),
  };
}

/** The attempt behind a handler's or a view's context: for {@link openScope}. */
const HOST = new Link<AttemptHost>('a session object’s context');

/**
 * Open a `ctx.stoppable` scope until `scope.release()`, for framework hooks. A
 * `pinned` scope is not paused by `ctx.suspendable`: for a framework whose next
 * attempt would lose the result of work suspended inside it.
 */
export function openScope(ctx: SessionContext, { pinned = false }: { pinned?: boolean } = {}): Scope {
  const host = HOST.of(ctx);
  if (host === undefined || !('working' in ctx)) throw new TypeError("openScope takes a handler's context");
  return host.stop.open({ stoppable: true, pinned });
}

/**
 * Run `handler`, then end `session`. A handler that fails after the
 * cancellation was delivered fails with `CancelledError`, decided when the
 * handler settles, not after the session is saved.
 */
export async function withAttempt<T>(
  handler: () => Promise<T>,
  session: Attempt,
  stop: AttemptHost['stop'],
): Promise<T> {
  let value: T;
  try {
    value = await handler();
  } catch (error) {
    return session.end({ error: stop.cancelled ? new restate.CancelledError() : error });
  }
  return session.end({ value });
}

function attempt(entry: HandlerEntry, host: AttemptHost, input: unknown, run: ResolvedEntry): Promise<unknown> {
  const { fn, view, object } = entry;
  const { defaultSerde: serde } = run;
  const session = new Attempt(host, view, { ...object.config, serde });
  session.openNow();
  if (entry.query) return withAttempt(() => runQuery(session, input), session, host.stop);
  const context = view ? contextOf(host, session.db, { view: true, serde }) : contextOf(host, session.db, { serde });
  return withAttempt(async () => fn(context as never, input), session, host.stop);
}

/**
 * The SDK handler of an entry, reached only on an endpoint the patch in
 * endpoint.ts does not cover (a fetch endpoint). It refuses: a session object
 * cannot run on the journaled SDK VM.
 */
function wrap(objectName: string, name: string) {
  return () => {
    throw new restate.TerminalError(
      `@restatedev/sessions: ${objectName}.${name} is a session object's handler, which runs on the explicit ` +
        'recovery VM. This endpoint does not route to it: serve the object from an endpoint built on the ' +
        "SDK's node entry point (`restate.endpoint()`, `restate.serve` or `connect`). A fetch endpoint " +
        'cannot run one.',
    );
  };
}

/**
 * Run entry `name` of `definition` for one attempt over `host`: from
 * handler.ts, with its options as {@link handlerEntry} resolved them on the
 * endpoint, or from a test.
 */
export function invoke(
  definition: { name: string },
  name: string,
  host: AttemptHost,
  input?: unknown,
  run?: ResolvedEntry,
) {
  const entry = OBJECT.of(definition)?.entries.get(name);
  if (entry === undefined) throw new Error(`${definition.name}.${name} is no handler or view of a session object`);
  return attempt(entry, host, input, run ?? resolved(entry, {}));
}

const isSdkHandler = (value: object) => Object.getOwnPropertySymbols(value).some((s) => s.description === 'Handler');

/** An inactivity timeout of the SDK's options, in milliseconds. */
const timeoutMs = (timeout: Duration | number | undefined) =>
  timeout === undefined ? undefined : millisOrDurationToMillis(timeout);

/**
 * The SDK options a session object refuses, where `options` sets them: the
 * state options, which it sets itself (the database owns the state), and
 * `onJournalMismatchErrors`, which has nothing to act on (an attempt is never
 * replayed, so no journal mismatches).
 */
export function refuseOptions(where: string, options: object | undefined): void {
  if (options === undefined) return;
  if ('state' in options || 'enableLazyState' in options) {
    throw new Error(`${where}: a session object sets its state options itself: leave out state and enableLazyState`);
  }
  if ('onJournalMismatchErrors' in options) {
    throw new Error(
      `${where}: onJournalMismatchErrors is not supported for session objects: their attempts are never replayed, ` +
        'so there is no journal to mismatch',
    );
  }
}

function handlerOf(
  objectName: string,
  name: string,
  entry: unknown,
  view: boolean,
  object: ObjectState,
  objectOptions: restate.ObjectOptions | undefined,
) {
  const [fn, options] =
    typeof entry === 'function'
      ? [entry, {}]
      : typeof entry === 'object' && entry !== null && typeof (entry as { handler?: unknown }).handler === 'function'
        ? (() => {
            const { handler, ...rest } = entry as { handler: Fn<never> } & HandlerOptions;
            return [handler, rest] as const;
          })()
        : [undefined, undefined];
  if (fn === undefined)
    throw new TypeError(`${objectName}.${name} is not a handler: a function, or { handler, ...options }`);
  if (isSdkHandler(fn)) {
    throw new TypeError(
      `${objectName}.${name} is an SDK handler: a session object's handlers are functions of its context. ` +
        'Put journaled work in a restate.object, service or workflow, and call it with ctx.rpc',
    );
  }
  refuseOptions(`${objectName}.${name}`, options);
  const opts = { ...options } as HandlerOptions;
  const made: HandlerEntry = { fn: fn as Fn<never>, view, options: opts, objectOptions, object };
  const sdk = wrap(objectName, name) as never;
  const handler = view ? restate.handlers.object.shared(opts, sdk) : restate.handlers.object.exclusive(opts, sdk);
  return { handler, entry: made };
}

/**
 * A session object: the state of each key is a SQL database.
 *
 * - `schema`: the steps that make each key's database, in order, applied
 *   once per key. A step that ran never changes: a change is a new step.
 * - `handlers`: run one at a time per key, each with a {@link SessionContext}.
 * - `views`: run beside the handlers, each with a {@link ViewContext}. They
 *   only read.
 *
 * Each entry is a function, or `{ handler, ...options }` with SDK handler
 * options. A name is a handler or a view, not both. `description`,
 * `metadata` and `options` are the SDK object fields.
 *
 *   const notes = restate.sessionObject({
 *     name: 'notes',
 *     schema: ['CREATE TABLE notes (text TEXT NOT NULL)'],
 *     handlers: {
 *       add: async (ctx, text: string) => {
 *         await ctx.db.execute('INSERT INTO notes (text) VALUES (?)', [text]);
 *       },
 *     },
 *     views: {
 *       list: async (ctx) => ctx.db.query<{ text: string }>('SELECT text FROM notes'),
 *     },
 *   });
 */
export function sessionObject<
  P extends string,
  // No defaults: a default stops each function's `ctx` from being inferred.
  H extends Record<string, Entry<SessionContext>>,
  V extends Record<string, Entry<ViewContext>>,
>(definition: {
  name: P;
  schema?: readonly Step[];
  handlers?: H;
  views?: V;
  description?: string;
  metadata?: Record<string, string>;
  options?: restate.ObjectOptions;
}): VirtualObjectDefinition<P, Functions<H> & Functions<V>> {
  // Here rather than on import, because the package declares `sideEffects: false` (see endpoint.ts).
  patchEndpoint();
  const { name, schema, handlers = {}, views = {}, description, metadata, options } = definition;
  const both = Object.keys(handlers).filter((key) => key in views);
  if (both.length > 0) throw new Error(`${name}: ${both.join(', ')} is a handler and a view: name one otherwise`);
  if (QUERY_HANDLER in handlers || QUERY_HANDLER in views) {
    throw new Error(`${name}: ${QUERY_HANDLER} is the name of the handler Restate queries the database with`);
  }
  refuseOptions(name, options);
  const object: ObjectState = { config: { schema: schema ? new Schema(name, schema) : undefined } };
  const sdkHandlers: Record<string, (ctx: restate.ObjectContext, input?: unknown) => Promise<unknown>> = {};
  const entries = new Map<string, HandlerEntry>();
  for (const [view, map] of [
    [false, handlers],
    [true, views],
  ] as const) {
    for (const [key, value] of Object.entries(map)) {
      const { handler, entry } = handlerOf(name, key, value, view, object, options);
      sdkHandlers[key] = handler;
      entries.set(key, entry);
    }
  }
  // Not one of the SDK object's handlers, so in no manifest: only Restate's runtime calls it.
  entries.set(QUERY_HANDLER, {
    fn: async () => undefined,
    view: true,
    query: true,
    options: {},
    objectOptions: options,
    object,
  });
  const made = restate.object({
    name,
    description,
    handlers: sdkHandlers,
    ...(metadata !== undefined ? { metadata } : {}),
    options: { ...sqlOptions, ...options },
  });
  OBJECT.on(made, { object, entries });
  return made;
}
