import { Bus } from '@opencode/core/bus';
import { Config } from '@opencode/core/config';
import { Database as OpenCodeDatabase } from '@opencode/core/database/database';
import { InstructionDiscovery } from '@opencode/core/instruction-discovery';
import { InstructionBuiltIns } from '@opencode/core/instructions/builtins';
import { fromPromise } from '@opencode/core/plugin/promise';
import { SdkPlugins } from '@opencode/core/plugin/sdk';
import { Session } from '@opencode/core/session';
import { SessionRestart } from '@opencode/core/session/execution/restart';
import { SessionStore } from '@opencode/core/session/store';
import type { Plugin } from '@opencode/plugin';
import { Plugin as EffectPlugin } from '@opencode/plugin/effect';
import { ServerFetch } from '@opencode/server/fetch';
import { createEmbeddedRoutes } from '@opencode/server/routes';
import { ServerWorkerd } from '@opencode/server/workerd';
import type * as restate from '@restatedev/sessions';
import { Cause, Context, Effect, Exit, Layer, Logger, References, Scope } from 'effect';
import type { SqlClient } from 'effect/sql';
import { sqlClientLayer, unwrapTerminal } from './sql.ts';

const ENVIRONMENT_INSTRUCTION = 'core/environment';
// NUL paths ensure OpenCode's migration cannot import a local CLI auth.json.
const NOWHERE = {
  home: '\0',
  data: '\0',
  cache: '\0',
  config: '\0',
  state: '\0',
  tmp: '\0',
  bin: '\0',
  log: '\0',
  repos: '\0',
};

const OpenCodeGlobal = Context.Service<
  Exclude<Layer.Services<typeof OpenCodeDatabase.layerFromClient>, SqlClient.SqlClient>,
  typeof NOWHERE
>('@opencode/Global');

const SILENT_LOGGER = Layer.merge(
  Logger.layer([], { mergeWithExisting: false }),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);

function openCodeDatabaseLayer(db: restate.Database) {
  return OpenCodeDatabase.layerFromClient.pipe(
    Layer.provide(sqlClientLayer(db)),
    Layer.provide(Layer.succeed(OpenCodeGlobal, OpenCodeGlobal.of(NOWHERE))),
  );
}

function discoveryOff(config: Record<string, unknown>) {
  return [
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
              load: (input) =>
                Effect.map(inner.load(input), (sources) => sources.filter((s) => s.key !== ENVIRONMENT_INSTRUCTION)),
            }),
          ),
        ).pipe(Layer.provide(layer)),
      ),
    ),
  ];
}

export interface BootOptions {
  config?: Record<string, unknown>;
  plugins?: Plugin.Plugin[];
  fetch?: typeof globalThis.fetch;
  /** When set, wraps every registered tool so an already-aborted turn neither starts a tool nor feeds its rejection back to the model. */
  signal?: AbortSignal;
}

export interface BootedHost {
  session: Session.Interface;
  store: SessionStore.Interface;
  bus: Bus.Interface;
  sweep: Effect.Effect<void, unknown>;
  run: <A, E>(effect: Effect.Effect<A, E>, options?: { signal?: AbortSignal }) => Promise<A>;
  close: () => Promise<void>;
}

/**
 * Registered last so every plugin tool respects the stop signal: never start `execute` once stopped (no post-cancel
 * `ctx.rpc`), and if `execute` settles after stop wait for OpenCode's cancel so it interrupts instead of asking the model.
 */
function toolGuardPlugin(signal: AbortSignal): EffectPlugin.Plugin {
  return EffectPlugin.define({
    id: 'restate.tool-guard',
    effect: (plugin) =>
      plugin.tool
        .transform((editor) => {
          for (const { id } of editor.list()) {
            editor.update(id, (tool) => {
              const original = tool.execute;
              if (typeof original !== 'function') return;
              tool.execute = (input, callCtx) => {
                const waitStop = callCtx.cancel ? callCtx.cancel.pipe(Effect.andThen(Effect.interrupt)) : Effect.never;
                if (signal.aborted) return waitStop;
                return original(input, callCtx).pipe(
                  Effect.catchCause((cause) =>
                    !Cause.hasInterruptsOnly(cause) && signal.aborted ? waitStop : Effect.failCause(cause),
                  ),
                  Effect.flatMap((result) => (signal.aborted ? waitStop : Effect.succeed(result))),
                );
              };
            });
          }
        })
        .pipe(Effect.asVoid),
  });
}

function runEffect<A, E>(effect: Effect.Effect<A, E>, options?: { signal?: AbortSignal }): Promise<A> {
  return Effect.runPromise(effect, options).catch((err: unknown) => {
    throw unwrapTerminal(err) ?? err;
  });
}

function isDatabaseReplacement(replacement: object): boolean {
  const key = Object.getOwnPropertySymbols(replacement).find((s) => s.description === 'LayerNode.Replacement');
  return Boolean(key && (replacement as Record<symbol, { source: unknown }>)[key]?.source === OpenCodeDatabase.node);
}

/** Wrap `baseFetch` so every request aborts when either the caller's signal (including `Request.signal`) or `stop` aborts. */
export function abortableFetch(baseFetch: typeof globalThis.fetch, stop: AbortSignal): typeof globalThis.fetch {
  return (input, init) => {
    const upstream = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return baseFetch(input, {
      ...init,
      signal: upstream ? AbortSignal.any([upstream, stop]) : stop,
    });
  };
}

/** Boot OpenCode's workerd profile on `db` through `createEmbeddedRoutes` + `ServerFetch.build`. */
export async function bootOpenCode(
  db: restate.Database,
  { config = {}, plugins = [], fetch, signal }: BootOptions = {},
): Promise<BootedHost> {
  const alarm = { setAlarm: async () => {}, deleteAlarm: async () => {} };
  const profile = { storage: alarm as never, models: { fetch: false } };
  const requests = new AbortController();
  const abortable = abortableFetch(fetch ?? globalThis.fetch, requests.signal);
  let store: SessionStore.Interface | undefined;
  const routes = createEmbeddedRoutes(
    ServerWorkerd.serverOptions({ ...profile, config: { content: JSON.stringify(config) }, fetch: abortable }),
    [
      OpenCodeDatabase.node.replace(openCodeDatabaseLayer(db)),
      ...ServerWorkerd.replacements(profile).filter((r: object) => !isDatabaseReplacement(r)),
      SessionStore.node.replace(
        SessionStore.node.mapLayer((layer) =>
          Layer.effect(
            SessionStore.Service,
            Effect.map(SessionStore.Service, (inner: SessionStore.Interface) => {
              store = inner;
              return inner;
            }),
          ).pipe(Layer.provide(layer)),
        ),
      ),
      SessionRestart.node.replace(
        SessionRestart.node.mapLayer(() => SessionRestart.layer({ maxAttempts: Infinity }) as never),
      ),
      ...discoveryOff(config),
    ],
  );
  const scope = Scope.makeUnsafe();
  const close = async () => {
    // Interrupt fibers before aborting HTTP requests so none treats the abort as a retryable error.
    try {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    } finally {
      requests.abort(new Error('the OpenCode host closed'));
    }
  };
  try {
    type HostServices = Context.Context<SdkPlugins.Service | Session.Service | Bus.Service | SessionRestart.Service>;
    const services = await runEffect<HostServices, unknown>(
      ServerFetch.build(routes.pipe(Layer.provideMerge(SILENT_LOGGER))).pipe(Scope.provide(scope)),
    );
    const sdkPlugins = Context.get(services, SdkPlugins.Service);
    for (const plugin of plugins) await runEffect(sdkPlugins.register(fromPromise(plugin)));
    if (signal !== undefined) await runEffect(sdkPlugins.register(toolGuardPlugin(signal)));
    const restart = Context.get(services, SessionRestart.Service);
    if (store === undefined) throw new Error('OpenCode SessionStore service was not constructed');
    return {
      session: Context.get(services, Session.Service),
      store,
      bus: Context.get(services, Bus.Service),
      sweep: restart.resumeSuspendedSessions,
      run: runEffect,
      close,
    };
  } catch (err) {
    await close().catch(() => {});
    throw err;
  }
}
