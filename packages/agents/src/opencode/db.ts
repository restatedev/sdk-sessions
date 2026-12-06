// Boots OpenCode 2.4's embedded host (@opencode/sdk) with its database in a
// database session. The host is OpenCode's workerd profile, the one it runs in
// a Cloudflare Durable Object (no environment of the host: no local
// filesystem, shell, npm or version control; config inline, plugins in code),
// with two changes: its idle alarm does nothing (there is no Durable Object to
// wake), and instead of a
// Durable Object's synchronous SQLite, OpenCode gets an asynchronous Effect
// SqlClient through `Database.configuredClient`, the seam OpenCode keeps for an
// injected client. Each OpenCode transaction is one session transaction, so a
// retry finds every committed transaction and nothing else.
//
// At boot OpenCode sweeps the turns a previous process left claimed
// (`SessionRestart`). `restart` chooses what happens to them.
//
// The machine: OpenCode's first boot on a database copies the logins of an
// OpenCode command line (`auth.json` in its data directory) into it. Here the
// database's migrations see a data directory no file system call takes, so
// that file is never read. By default OpenCode also discovers nothing on the
// machine (no skills, `AGENTS.md`, `opencode.json` or instruction files of the
// home, its config directory, the system directory or the working directory),
// and its model requests carry no environment block (the working directory,
// the platform, its temporary directory); `machine: true` gives back the
// skills, the config files and the environment block. Instruction files
// (`AGENTS.md`, a config's `instructions`) OpenCode reads through its host
// environment, which the workerd profile does not give it: none is read
// either way.
//
// OpenCode 2.4.5 makes a model request without an abort signal: `streamLanguage`
// calls `doStream` without one, and interrupting the fiber abandons the request.
// So neither an interrupt nor closing the host stops a request that has not
// started streaming. The fetch it is made with does reach it (OpenCode's `fetch`
// server option, which the AI SDK provider is given), so the host's fetch adds
// a signal that `close` aborts after interrupting OpenCode's fibers.
import { Context, Deferred, Effect, Exit, Layer, Option, Scope } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlClient, Statement } from 'effect/sql';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import type { Connection } from 'effect/sql/SqlConnection';
import { Config } from '@opencode/core/config';
import { Database as OpenCodeDatabase } from '@opencode/core/database/database';
import { InstructionDiscovery } from '@opencode/core/instruction-discovery';
import { InstructionBuiltIns } from '@opencode/core/instructions/builtins';
import { fromPromise } from '@opencode/core/plugin/promise';
import { SessionRestart } from '@opencode/core/session/execution/restart';
import { ServerWorkerd } from '@opencode/server/workerd';
import { OpenCode } from '@opencode/sdk/effect';
import type { Plugin } from '@opencode/plugin';
import type { DatabaseWriter, Database, SqlValue } from '@restatedev/sessions';

/** Once `closed`, every later statement fails. */
export interface Fence {
  closed: boolean;
}

const error = (operation: string, cause: unknown) =>
  new SqlError({
    reason: new UnknownError({
      cause,
      message: cause instanceof Error ? cause.message : String(cause),
      operation,
    }),
  });

const InTransaction = Context.Service<SqlClient.TransactionConnection, SqlClient.TransactionConnection.Service>(
  '@restatedev/agents/OpenCodeTransaction',
);

/**
 * A connection whose statements go to `target` (the session, or a transaction), one at a time as in OpenCode's own
 * clients, and are refused once `fence` closes.
 */
function connection(target: DatabaseWriter, fence: Fence): Connection {
  // The compiler has already turned OpenCode's values into SQL values.
  const exec = <T>(read: (sql: string, params: SqlValue[]) => Promise<T>, sql: string, params: readonly unknown[]) =>
    Effect.tryPromise({
      try: async () => {
        if (fence.closed) throw new Error('the attempt is over');
        return read(sql, params as SqlValue[]);
      },
      catch: (cause) => error('execute', cause),
    });
  const run = (sql: string, params: readonly unknown[] = []) => exec((s, p) => target.query(s, p), sql, params);
  const runValues = (sql: string, params: readonly unknown[] = []) => exec((s, p) => target.values(s, p), sql, params);
  const transformed: Connection['execute'] = (sql, params, transformRows) =>
    transformRows ? Effect.map(run(sql, params), transformRows) : run(sql, params);
  return {
    execute: transformed,
    executeRaw: (sql, params) => run(sql, params),
    executeValues: (sql, params) => runValues(sql, params),
    executeValuesUnprepared: (sql, params) => runValues(sql, params),
    executeUnprepared: transformed,
    executeStream: () => {
      throw new Error('executeStream is not supported');
    },
  };
}

function sqlClient(db: Database, fence: Fence): Layer.Layer<SqlClient.SqlClient> {
  // `effect` as one SQL transaction: commits when it succeeds, rolls back when it fails.
  const withTransaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.withFiber<A, E | SqlError, R>((fiber) => {
      if (Option.isSome(Context.getOption(fiber.context, InTransaction))) {
        return Effect.fail(error('transaction', new Error('nested transactions are not supported')));
      }
      return Effect.callback<A, E | SqlError, R>((resume) => {
        const rollback = new Error('rollback');
        let interrupted = false;
        let resumed = false;
        // Resolves on commit. Rejects with `rollback` once `effect` failed, or
        // with the error of BEGIN or COMMIT.
        const ended: Promise<void> = db.transaction(
          (tx) =>
            new Promise<void>((resolve, reject) => {
              if (interrupted) return reject(rollback);
              const inner = Effect.provideContext(
                effect,
                Context.add(fiber.context, InTransaction, [connection(tx, fence), 0]),
              );
              resumed = true;
              resume(
                // A finalizer, so the body settles however `effect` ends, interruption included: otherwise the
                // transaction would hold the session forever.
                Effect.onExit(inner, (exit) => {
                  if (Exit.isSuccess(exit)) {
                    resolve();
                    return Effect.void;
                  }
                  reject(rollback);
                  return Effect.promise(() => settled);
                }).pipe(
                  // The commit is part of the transaction: if it fails, so does the transaction.
                  Effect.flatMap((value) =>
                    Effect.as(Effect.tryPromise({ try: () => ended, catch: (e) => error('commit', e) }), value),
                  ),
                ),
              );
            }),
        );
        const settled = ended.catch((cause: unknown) => {
          // BEGIN failed: `effect` never ran.
          if (!resumed && cause !== rollback) resume(Effect.fail(error('transaction', cause)));
        });
        return Effect.suspend(() => {
          interrupted = true;
          return Effect.promise(() => settled);
        });
      });
    });

  const make = Effect.gen(function* () {
    const client = yield* SqlClient.make({
      // Outside a transaction, a statement commits as it runs.
      acquirer: Effect.succeed(connection(db, fence)),
      compiler: Statement.makeCompilerSqlite(),
      driver: 'sqlite-restate',
      spanAttributes: [['db.system.name', 'sqlite']],
      transactionService: InTransaction,
    });
    return Object.assign(client, { withTransaction, transactionStatements: false });
  });
  return Layer.effect(SqlClient.SqlClient, make).pipe(Layer.provide(Reactivity.layer));
}

/**
 * What a boot does with the turns a previous process left claimed:
 *
 * - `resume`: OpenCode's restart, however often the turn was resumed before
 *   (Restate's retry policy decides): a synthetic "Continue" message, the
 *   turn's running tool calls failed, and a new step.
 * - `none`: nothing, and the claims stay. For a reader beside a running turn.
 */
export type Restart = 'resume' | 'none';

export interface OpenOptions {
  /** OpenCode plugins: models, tools, agents. */
  plugins?: Plugin.Plugin[];
  /** OpenCode's config (opencode.json), inline. */
  config?: Record<string, unknown>;
  /** Once closed, every statement fails (default: never closed). Used by tests. */
  fence?: Fence;
  /** What this boot does with the turns left claimed (default `resume`). */
  restart?: Restart;
  /** The fetch for OpenCode's HTTP requests, model requests included (default `globalThis.fetch`). */
  fetch?: typeof globalThis.fetch;
  /**
   * Whether OpenCode takes what it finds on the machine into its model requests, as its command line does (default
   * `false`), for a coding agent in a checked-out repository. It lets in the skills (`SKILL.md`) of `~/.claude/skills`,
   * `~/.agents/skills` and OpenCode's config directory (`$XDG_CONFIG_HOME/opencode`), and of the `.claude`,
   * `.agents` and `.opencode` directories of the working directory and its parents; the `opencode.json` files there,
   * the system directory's and macOS managed preferences; and the environment block (the working directory, its root,
   * whether it is a git repository, the platform, OpenCode's temporary directory). Instruction files (`AGENTS.md`, the
   * files a config names) OpenCode reads through its host environment, which this profile does not give it: none is
   * read either way.
   *
   * Off, the model is told only what the plugins and `config` say, besides OpenCode's own prompts and skills and
   * today's date. Never the machine's credentials: OpenCode's import of a command line's `auth.json` stays off either
   * way.
   */
  machine?: boolean;
}

/** A booted OpenCode: `call` runs one of `client`'s calls (which return Effects); `close` shuts it down. */
export interface Host {
  client: OpenCode.Interface;
  call<A, E, R>(effect: Effect.Effect<A, E, R>): Promise<A>;
  /**
   * Settles when the boot's sweep of claimed turns is done (for `resume`, when
   * their resumes have started). A prompt submitted earlier may join a claimed turn.
   */
  swept: Promise<void>;
  /** Interrupts OpenCode's fibers, then aborts the HTTP requests they left open, streaming or not. */
  close(): Promise<void>;
}

const restarts = (restart: Restart): Layer.Layer<SessionRestart.Service, never, unknown> =>
  restart === 'none'
    ? Layer.succeed(SessionRestart.Service, { resumeSuspendedSessions: Effect.void })
    : SessionRestart.layer({ maxAttempts: Infinity });

/** `layer`, whose sweep completes `done` when it ends, however it ends. */
const observed = (
  layer: Layer.Layer<SessionRestart.Service, never, unknown>,
  done: Deferred.Deferred<void, unknown>,
): Layer.Layer<SessionRestart.Service, never, unknown> =>
  Layer.effect(
    SessionRestart.Service,
    Effect.map(SessionRestart.Service, (inner: SessionRestart.Interface) =>
      SessionRestart.Service.of({
        resumeSuspendedSessions: inner.resumeSuspendedSessions.pipe(
          Effect.onExit((exit) => Effect.asVoid(Deferred.done(done, Exit.asVoid(exit)))),
        ),
      }),
    ),
  ).pipe(Layer.provide(layer));

/**
 * OpenCode's `Global` service (its directories on the machine), by its key: `@opencode/util`, which declares it, is
 * not a dependency of this package.
 */
const OpenCodeGlobal = Context.Service<
  Exclude<Layer.Services<typeof OpenCodeDatabase.layerFromClient>, SqlClient.SqlClient>,
  Record<'home' | 'data' | 'cache' | 'config' | 'state' | 'tmp' | 'bin' | 'log' | 'repos', string>
>('@opencode/Global');

/**
 * OpenCode's database over `db`, whose migrations see every directory of `Global` as a path that holds a NUL, which no
 * file system call takes: the one that imports a command line's logins (`auth.json` in the data directory) fails to
 * read it before it reaches the disk, and imports nothing.
 */
const database = (db: Database, fence: Fence) => {
  const nowhere = '\0';
  const directories = Layer.succeed(
    OpenCodeGlobal,
    OpenCodeGlobal.of({
      home: nowhere,
      data: nowhere,
      cache: nowhere,
      config: nowhere,
      state: nowhere,
      tmp: nowhere,
      bin: nowhere,
      log: nowhere,
      repos: nowhere,
    }),
  );
  return OpenCodeDatabase.layerFromClient.pipe(Layer.provide(sqlClient(db, fence)), Layer.provide(directories));
};

/** The key of OpenCode's environment block among its built-in instruction sources. */
const ENVIRONMENT = 'core/environment';
/** OpenCode's discovery off: no config, skill or instruction file of the machine, and no environment block. */
const discoveryOff = (config: Record<string, unknown>) => [
  // `project` and `global` off leave out the `.claude` and `.agents` directories and the managed preferences too;
  // `system` off spares even resolving the system directory's path.
  Config.node.replace(
    Config.configured({ project: false, global: false, system: false, content: JSON.stringify(config) }),
  ),
  InstructionDiscovery.node.replace(InstructionDiscovery.configured({ project: false, global: false })),
  InstructionBuiltIns.node.replace(
    InstructionBuiltIns.node.mapLayer((layer) =>
      Layer.effect(
        InstructionBuiltIns.Service,
        Effect.map(InstructionBuiltIns.Service, (inner: InstructionBuiltIns.Interface) =>
          InstructionBuiltIns.Service.of({
            load: (input) => Effect.map(inner.load(input), (sources) => sources.filter((s) => s.key !== ENVIRONMENT)),
          }),
        ),
      ).pipe(Layer.provide(layer)),
    ),
  ),
];

/** What a replacement replaces: `LayerNode`'s own record of it (its source node). */
const sourceOf = (replacement: ReturnType<typeof ServerWorkerd.replacements>[number]): unknown => {
  const key = Object.getOwnPropertySymbols(replacement).find((s) => s.description === 'LayerNode.Replacement');
  return key && (replacement as unknown as Record<symbol, { source: unknown }>)[key]?.source;
};

/** Boots OpenCode with its database in `db`. Close the host when done. */
export async function openOpenCode(
  db: Database,
  {
    plugins = [],
    config = {},
    fence = { closed: false },
    restart = 'resume',
    fetch,
    machine = false,
  }: OpenOptions = {},
): Promise<Host> {
  // The workerd profile, except its database, which is replaced first, and its idle alarm, a Durable Object's, which
  // does nothing here. The Effect API's `OpenCode.create` takes replacements, unlike the Promise API.
  const alarm = { setAlarm: async () => {}, deleteAlarm: async () => {} };
  const profile = { storage: alarm as never, models: { fetch: false } };
  // Match by the node each replacement replaces, not by position, which differs between OpenCode versions.
  const rest = ServerWorkerd.replacements(profile).filter(
    (r: Parameters<typeof sourceOf>[0]) => sourceOf(r) !== OpenCodeDatabase.node,
  );
  // Added to every request OpenCode makes. `close` aborts it.
  const requests = new AbortController();
  const send = fetch ?? ((input, init) => globalThis.fetch(input, init));
  const abortable: typeof globalThis.fetch = (input, init) =>
    send(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, requests.signal]) : requests.signal });
  const scope = Scope.makeUnsafe();
  const done = Deferred.makeUnsafe<void, unknown>();
  const sweep = observed(restarts(restart), done);
  const client = await Effect.runPromise(
    OpenCode.create(
      {
        ...ServerWorkerd.serverOptions({ ...profile, config: { content: JSON.stringify(config) }, fetch: abortable }),
        plugins: plugins.map(fromPromise),
      },
      {
        overrides: [
          OpenCodeDatabase.node.replace(database(db, fence)),
          ...rest,
          SessionRestart.node.replace(SessionRestart.node.mapLayer(() => sweep as never)),
          // After the server's own replacements of these nodes, so they win.
          ...(machine ? [] : discoveryOff(config)),
        ],
      },
    ).pipe(Scope.provide(scope)),
  ).catch(async (cause: unknown) => {
    // A failed boot closes what it opened, then aborts the requests it made, as `close` does.
    try {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    } catch {
      // The boot's error is the one to report.
    } finally {
      requests.abort(new Error('the OpenCode host failed to boot'));
    }
    throw cause;
  });
  const swept = Effect.runPromise(Deferred.await(done));
  // A sweep that `close` cuts off rejects: a caller that never awaits it must not get an unhandled rejection.
  swept.catch(() => {});
  return {
    client,
    call: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.runPromise(effect as Effect.Effect<A, E>),
    swept,
    close: async () => {
      // Interrupt the fibers first, so none sees the abort as a failed request and retries it. Interrupting a
      // fiber abandons its request without waiting for it.
      try {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      } finally {
        requests.abort(new Error('the OpenCode host closed'));
      }
    },
  };
}
