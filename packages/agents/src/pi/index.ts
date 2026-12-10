import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Message } from '@earendil-works/pi-ai';
// pi-ai's subpath: its root index loads every provider.
import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  type AgentChange,
  createRegistry,
  defineExtension,
  Harness,
  type HarnessOptions,
  type HarnessSettings,
  ROOT_CONVERSATION_ID,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import * as restate from '@restatedev/sessions';
import { openStorage } from './storage.ts';

export { openStorage, SqlDatabase } from './storage.ts';

const ABORTED = 'aborted';
const DETAIL_LIMIT = 1000;

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  const aborted = Promise.withResolvers<undefined>();
  const onAbort = () => aborted.resolve(undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  return Promise.race([promise.catch(() => undefined), aborted.promise]).finally(() =>
    signal.removeEventListener('abort', onAbort),
  );
}

type TelemetryContext = NonNullable<HarnessOptions['telemetry']>;
type TelemetrySpan = Parameters<Parameters<TelemetryContext['startSpan']>[1]>[0];

export type PiOptions<Tool extends ToolRegistration = ToolRegistration> = Omit<
  HarnessOptions<Tool>,
  'registry' | 'readOnly'
> & {
  /** Tools installed in the Harness's registry as the extension `'tools'`. */
  tools?: readonly Tool[];
  /** Agent used when creating the root conversation on a key's first turn. */
  agent?: AgentChange;
  /** Chord context of pi's calls. Default: `BACKGROUND_CONTEXT`. */
  context?: Context;
};

export interface AskOptions {
  /** Submission request id. Default: `ctx.request.id`. */
  requestId?: string;
}

/** Telemetry adapter that observes pi's model requests and tool calls as Restate spans. */
export function spans(ctx: restate.SessionContext, signal?: AbortSignal): TelemetryContext {
  const open = (name: string) => {
    const done = Promise.withResolvers<void>();
    ctx.span(name, () => done.promise).catch(() => undefined);
    return done;
  };
  const noop: TelemetrySpan = {
    startSpan: (options, callback) => telemetry.startSpan(options, callback),
    addLink() {},
    addEvent() {},
    setAttributes() {},
    setStatus() {},
  };
  const telemetry: TelemetryContext = {
    async startSpan(options, callback) {
      const attrs = options.attributes;
      const isModel = options.name === 'pi.ai.request' || options.name === 'pi.ai.poll';
      const isTool = options.name === 'pi.durable.phase' && attrs?.['task.name'] === 'pi.tool' && attrs?.kind === 'run';
      if (!isModel && !isTool) return callback(noop);

      let done = isModel ? open(`model ${String(attrs?.provider)}/${String(attrs?.model)}`) : undefined;
      let failure: string | undefined;
      try {
        return await callback({
          ...noop,
          setAttributes(next) {
            if (isTool && done === undefined && typeof next['tool.name'] === 'string') {
              done = open(`tool ${next['tool.name']}`);
            }
            if (next.stop === ABORTED || next.outcome === ABORTED) failure = ABORTED;
          },
          setStatus(status) {
            if (status.status === 'error') failure = status.error?.message || status.error?.name || 'error';
          },
        });
      } catch (error) {
        if (failure === undefined) {
          failure = error instanceof Error ? error.message || error.name : String(error);
        }
        throw error;
      } finally {
        const cancelled = Boolean(signal?.aborted && signal.reason instanceof restate.CancelledError);
        if (cancelled) {
          done?.reject(new Error(ABORTED));
        } else if (!ctx.request.attemptCompletedSignal.aborted) {
          if (failure === undefined) {
            done?.resolve();
          } else {
            const bounded = failure.length > DETAIL_LIMIT ? `${failure.slice(0, DETAIL_LIMIT)}…` : failure;
            done?.reject(new Error(bounded));
          }
        }
      }
    },
  };
  return telemetry;
}

/**
 * pi's settings with `ask`'s defaults, each unless the caller sets it. `restartLimit: Infinity`: every attempt end
 * looks like a restart to pi. `afterFailedRun: 'continue'`: when a run left by an earlier invocation fails, pi starts
 * the next run with the message queued behind it; pi's default keeps it queued until the next input, which cannot
 * arrive while `ask` waits and holds the key.
 */
function withDefaults(given: HarnessSettings | undefined): HarnessSettings {
  return {
    ...given,
    restartLimit: given?.restartLimit ?? Infinity,
    afterFailedRun: given?.afterFailedRun ?? 'continue',
  };
}

/** `withDefaults` over either form of pi's `settings` option: the settings, or a function returning them. */
function withDefaultSettings(settings: HarnessOptions['settings']): HarnessOptions['settings'] {
  return typeof settings === 'function' ? () => withDefaults(settings()) : withDefaults(settings);
}

function waitAbort(signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
}

/**
 * Guard a tool's `execute` against the stop signal: never start `execute` once the turn is stopped (so a tool cannot
 * issue an uncancelled `ctx.rpc` after cancellation was delivered), and if `execute` ends after the turn stopped, wait
 * for pi's own abort signal so pi aborts the tool instead of giving its result or its error to the model.
 */
function guardTools<Tool extends ToolRegistration>(tools: readonly Tool[], signal: AbortSignal): Tool[] {
  return tools.map((tool) => ({
    ...tool,
    execute: (async (args, api, context) => {
      if (signal.aborted) {
        await waitAbort(context.abortSignal);
        throw signal.reason;
      }
      try {
        return await tool.execute(args, api, context);
      } finally {
        if (signal.aborted) await waitAbort(context.abortSignal);
      }
    }) as Tool['execute'],
  }));
}

async function turn(
  harness: Harness,
  message: string,
  requestId: string,
  agent: AgentChange | undefined,
  context: Context,
): Promise<string> {
  const root = await harness.root(context, { agent });
  const submission = await root.submit({ type: 'input', content: message, requestId }, context);
  const settled = await submission.wait(context);
  if (settled.type !== 'input' || settled.status !== 'done') {
    throw new restate.TerminalError(`unanswered: ${settled.reason ?? settled.status}`);
  }
  const { items } = await root.entries(
    { minEntryId: settled.answer, maxEntryId: settled.answer },
    1,
    undefined,
    context,
  );
  const reply = items[0]?.model?.findLast((m) => m.role === 'assistant');
  if (reply === undefined) {
    throw new restate.TerminalError(`pi stored no reply as the answer ${settled.answer}`);
  }
  return contentText(reply.content, '');
}

/** Run one retry-safe turn on pi's root conversation and return the answer's text. */
export function ask<Tool extends ToolRegistration = ToolRegistration>(
  ctx: restate.SessionContext,
  options: PiOptions<Tool>,
  message: string,
  askOptions?: AskOptions,
): Promise<string> {
  const requestId = askOptions?.requestId ?? ctx.request.id;
  const { tools, agent, context = BACKGROUND_CONTEXT, ...open } = options;
  return ctx.stoppable(async (signal) => {
    if (signal.aborted && !(signal.reason instanceof restate.CancelledError)) throw signal.reason;
    const registry = createRegistry<Tool>();
    if (tools !== undefined) registry.install(defineExtension({ name: 'tools', tools: guardTools(tools, signal) }));
    const harness = await Harness.open(
      await openStorage(ctx.db),
      {
        ...open,
        registry,
        settings: withDefaultSettings(open.settings),
        telemetry: open.telemetry ?? spans(ctx, signal),
      },
      context,
    );

    const stopped = Promise.withResolvers<never>();
    const onAbort = () => stopped.reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    let answer: string;
    try {
      if (signal.aborted) throw signal.reason;
      const running = turn(harness, message, requestId, agent, context);
      running.catch(() => undefined);
      answer = await Promise.race([running, stopped.promise]);
    } catch (error) {
      signal.removeEventListener('abort', onAbort);
      if (!signal.aborted) {
        await harness.close(context).catch(() => undefined);
        throw error;
      }
      if (signal.reason instanceof restate.CancelledError) {
        // Cancellation: store pi's abort so no later invocation resumes the turn, raced against attempt end.
        await raceWithAbort(
          (async () => {
            await harness
              .conversation(ROOT_CONVERSATION_ID, context)
              .then((root) => root?.abort(context))
              .catch(() => undefined);
            await harness.close(context).catch(() => undefined);
          })(),
          ctx.request.attemptCompletedSignal,
        );
      } else {
        // Attempt ended: store nothing, close without waiting, reject at once.
        void harness.close(context).catch(() => undefined);
      }
      throw signal.reason;
    }
    signal.removeEventListener('abort', onAbort);
    await harness.close(context);
    return answer;
  });
}

/** Read the root conversation's messages (`[]` before its first turn) without resuming any work. */
export async function messages<Tool extends ToolRegistration = ToolRegistration>(
  ctx: restate.SessionContext,
  options: PiOptions<Tool>,
): Promise<readonly Message[]> {
  const { tools: _tools, agent: _agent, context = BACKGROUND_CONTEXT, ...open } = options;
  const harness = await Harness.open(
    await openStorage(ctx.db),
    { ...open, registry: createRegistry<Tool>(), readOnly: true },
    context,
  );
  try {
    const root = await harness.conversation(ROOT_CONVERSATION_ID, context);
    return root ? (await root.context(context)).messages : [];
  } finally {
    await harness.close(context).catch(() => undefined);
  }
}
