// Session objects: Restate virtual objects whose state is a SQL database per
// key. Handlers run one at a time per key, and views run beside them. Each gets
// a context with the key, the request, the database and calls.
import * as restate from '@restatedev/restate-sdk';
import type { Serde, VirtualObjectDefinition } from '@restatedev/restate-sdk-core';
import { type Rpc, rpcOf, type Send, sendOf } from './calls.ts';
import type { DatabaseReader, Stoppable, Suspendable, Working } from './database.ts';
import { ensureOf, ensuring, Schema, type Step } from './schema.ts';
import { patchEndpoint } from './endpoint.ts';
import type { AttemptHost } from './host.ts';
import { Link } from './link.ts';
import { type Database, Attempt, type ObjectConfig } from './session.ts';
import type { Scope, Stop } from './stop.ts';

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
  /** The request: id (the same on every attempt), headers, target and `attemptCompletedSignal`. */
  readonly request: restate.Request;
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
   * silent for 20 seconds (`RESTATE_SESSIONS_HEARTBEAT`, in milliseconds),
   * whatever it waits for.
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
}

/**
 * The context of a session object's view. A view runs beside the handlers
 * and reads the database as committed when its invocation started, whatever
 * the handlers commit meanwhile. It writes and sends nothing, but it can
 * cancel an invocation, such as a handler of the same object (a Stop button).
 */
export interface ViewContext {
  readonly key: string;
  readonly request: restate.Request;
  readonly db: DatabaseReader;
  readonly rpc: Rpc;
  readonly cancel: Cancel;
}

/**
 * Cancel the invocation `invocationId` (such as `inv_1f…`), as the Restate
 * admin API does. The cancel is sent immediately and is not awaited.
 * Cancelling an invocation that already ended does nothing, so a retry that
 * cancels it again is harmless.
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

/** Hides the database state (`v22/...`) and its `sync` entries from the journal view of the Restate UI. */
export const sqlMetadata = {
  'dev.restate.tooling.journal.hidden.names': 'sync',
  'dev.restate.tooling.journal.hidden.name.prefix': 'v22/',
};

// Every handler uses explicit recovery: a retry makes different reads than a replayed journal would.
export const recovery = () => restate.internal.explicitRecovery();

interface ObjectState {
  readonly config: ObjectConfig;
}

interface HandlerEntry {
  fn: Fn<never>;
  view: boolean;
  explicit: boolean;
  /** JSON unless the entry options set serdes. */
  inputSerde: Serde<unknown>;
  outputSerde: Serde<unknown>;
  /** The handler option: which errors end the invocation instead of being retried. */
  asTerminalError?: (error: unknown) => Error | undefined;
  object: ObjectState;
}

/** What {@link serveSession} needs to run entry `name`, if `definition` is a session object. */
export function handlerEntry(
  definition: object,
  name: string,
):
  | {
      view: boolean;
      explicit: boolean;
      inputSerde: Serde<unknown>;
      outputSerde: Serde<unknown>;
      asTerminalError?: (error: unknown) => Error | undefined;
    }
  | undefined {
  const entry = OBJECT.of(definition)?.entries.get(name);
  if (entry === undefined) return undefined;
  const { view, explicit, inputSerde, outputSerde, asTerminalError } = entry;
  return { view, explicit, inputSerde, outputSerde, asTerminalError };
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

/** The context of a handler (or, with `view`, of a view) over `host`. Tests use it too. */
export function contextOf(host: AttemptHost, db: Database, options: { view: true }): ViewContext;
export function contextOf(host: AttemptHost, db: Database, options?: { view?: false }): SessionContext;
export function contextOf(
  host: AttemptHost,
  db: Database,
  { view = false }: { view?: boolean } = {},
): SessionContext | ViewContext {
  const { key, request, stop } = host;
  const rpc = rpcOf((call) => host.call(call));
  const cancel: Cancel = (invocationId) => {
    // The SDK parser checks no more than this. A retry would fail the same way, so it is terminal.
    if (!invocationId.startsWith('inv')) throw new restate.TerminalError(`not an invocation id: ${invocationId}`);
    host.cancel(restate.InvocationIdParser.fromString(invocationId).toString());
  };
  if (view) return Object.freeze({ key, request, db: readerOf(db), rpc, cancel });
  const context: SessionContext = {
    key,
    request,
    db,
    rpc,
    send: sendOf((send) => host.send(send)),
    cancel,
    working: (fn) => stop.working(fn),
    stoppable: (fn) => stop.stoppable(fn),
    suspendable: (fn) => stop.suspendable(fn),
  };
  return Object.freeze(STOP.on(context, stop));
}

const STOP = new Link<Stop>('a handler’s context');

/**
 * Open a `ctx.stoppable` scope until `scope.release()`, for framework hooks. A
 * `pinned` scope is not paused by `ctx.suspendable`: for a framework whose next
 * attempt would lose the result of work suspended inside it.
 */
export function openScope(ctx: SessionContext, { pinned = false }: { pinned?: boolean } = {}): Scope {
  const stop = STOP.of(ctx);
  if (stop === undefined) throw new TypeError("openScope takes a handler's context");
  return stop.open({ stoppable: true, pinned });
}

/**
 * Run `handler`, then end `session`. A handler that fails after the
 * cancellation was delivered fails with `CancelledError`, decided when the
 * handler settles, not after the session is saved.
 */
export async function withAttempt<T>(handler: () => Promise<T>, session: Attempt, stop: Stop): Promise<T> {
  let value: T;
  try {
    value = await handler();
  } catch (error) {
    return session.end({ error: stop.cancelled ? new restate.CancelledError() : error });
  }
  return session.end({ value });
}

function attempt({ fn, view, object }: HandlerEntry, host: AttemptHost, input: unknown): Promise<unknown> {
  const session = new Attempt(host, view, object.config);
  session.openNow();
  const context = view ? contextOf(host, session.db, { view: true }) : contextOf(host, session.db);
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

/** Run entry `name` of `definition` for one attempt over `host`: from handler.ts, or from a test. */
export function invoke(definition: { name: string }, name: string, host: AttemptHost, input?: unknown) {
  const entry = OBJECT.of(definition)?.entries.get(name);
  if (entry === undefined) throw new Error(`${definition.name}.${name} is no handler or view of a session object`);
  return attempt(entry, host, input);
}

const isSdkHandler = (value: object) => Object.getOwnPropertySymbols(value).some((s) => s.description === 'Handler');

function handlerOf(objectName: string, name: string, entry: unknown, view: boolean, object: ObjectState) {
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
  const opts = { ...options, ...recovery() } as HandlerOptions;
  const explicit = (options as HandlerOptions).explicitCancellation === true;
  const serdes = options as {
    input?: Serde<unknown>;
    output?: Serde<unknown>;
    asTerminalError?: (error: unknown) => Error | undefined;
  };
  const made: HandlerEntry = {
    fn: fn as Fn<never>,
    view,
    explicit,
    inputSerde: serdes.input ?? (restate.serde.json as Serde<unknown>),
    outputSerde: serdes.output ?? (restate.serde.json as Serde<unknown>),
    asTerminalError: serdes.asTerminalError,
    object,
  };
  const sdk = wrap(objectName, name) as never;
  const handler = view ? restate.handlers.object.shared(opts, sdk) : restate.handlers.object.exclusive(opts, sdk);
  return { handler, entry: made };
}

/**
 * A virtual object whose state is a SQL database per key.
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
  // The database owns the state, so the session object sets the state options.
  if (options && ('state' in options || 'enableLazyState' in options)) {
    throw new Error(`${name}: a session object sets its state options itself: leave out state and enableLazyState`);
  }
  const object: ObjectState = { config: { schema: schema ? new Schema(name, schema) : undefined } };
  const sdkHandlers: Record<string, (ctx: restate.ObjectContext, input?: unknown) => Promise<unknown>> = {};
  const entries = new Map<string, HandlerEntry>();
  for (const [view, map] of [
    [false, handlers],
    [true, views],
  ] as const) {
    for (const [key, value] of Object.entries(map)) {
      const { handler, entry } = handlerOf(name, key, value, view, object);
      sdkHandlers[key] = handler;
      entries.set(key, entry);
    }
  }
  const made = restate.object({
    name,
    description,
    handlers: sdkHandlers,
    metadata: { ...sqlMetadata, ...metadata },
    options: { ...sqlOptions, ...options },
  });
  OBJECT.on(made, { object, entries });
  return made;
}
