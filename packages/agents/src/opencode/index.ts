import type { Bus } from '@opencode/core/bus';
import type { Session } from '@opencode/core/session';
import { SessionEvent } from '@opencode/core/session/event';
import type { SessionMessage } from '@opencode/core/session/message';
import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/sessions';
import { database } from '@restatedev/sessions/internal';
import { Effect, Option, Queue, Stream } from 'effect';
import { type BootedHost, bootOpenCode } from './host.ts';
import { SpanTracker } from './spans.ts';

const DATABASE_NAME = 'opencode';
const SESSION_ID = 'ses_main' as Session.ID;
// Neutral POSIX root: workerd sets EnvironmentHost.unavailableLayer so no host filesystem is read,
// and Session.create stores this path instead of the process's working directory.
const SESSION_DIRECTORY = '/';

export type OpenCodeMessage = SessionMessage.Info;

export interface OpenCodeOptions {
  /** OpenCode's config (`opencode.json`), inline. */
  config?: Record<string, unknown>;
  /** The session's model. */
  model?: { providerID: string; id: string };
  /** The session's agent. */
  agent?: string;
  /** OpenCode plugins (models, tools, agents). A function receives the invocation's `ctx`. */
  plugins?: Plugin.Plugin[] | ((ctx: restate.SessionContext) => Plugin.Plugin[]);
  /**
   * Fetch for OpenCode's HTTP requests (default `globalThis.fetch`). A provider on a WebSocket transport, which
   * OpenCode's OpenAI provider uses by default, does not go through it.
   */
  fetch?: typeof globalThis.fetch;
}

export interface AskOptions {
  /** Message id (`msg_` + `requestId`). Default: `ctx.request.id`. */
  requestId?: string;
}

const isNotFound = (err: unknown) =>
  typeof err === 'object' && err !== null && Reflect.get(err, '_tag') === 'Session.NotFoundError';
const isInboxConflict = (err: unknown) =>
  typeof err === 'object' && err !== null && Reflect.get(err, '_tag') === 'Session.InboxConflictError';
const isPromptConflict = (err: unknown) =>
  typeof err === 'object' && err !== null && Reflect.get(err, '_tag') === 'Session.PromptConflictError';

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  const aborted = Promise.withResolvers<undefined>();
  const onAbort = () => aborted.resolve(undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  return Promise.race([promise.catch(() => undefined), aborted.promise]).finally(() =>
    signal.removeEventListener('abort', onAbort),
  );
}

/**
 * `Session.interrupt` returns false when nothing runs in this process (a retry that started cancelled).
 * End any claimed turn with OpenCode's own events and release its claim atomically so no later sweep resumes it.
 */
async function interruptClaimed(
  host: BootedHost,
  id: SessionMessage.ID,
  ended: { signal: AbortSignal },
): Promise<void> {
  try {
    await host.run(host.session.cancelInbox({ sessionID: SESSION_ID, inboxID: id }), ended);
  } catch (err) {
    if (!isNotFound(err) && !isInboxConflict(err)) throw err;
  }
  const suspended = await host.run(host.store.listSuspended(), ended);
  if (!suspended.includes(SESSION_ID)) return;
  const all = await host.run(host.session.messages({ sessionID: SESSION_ID, order: 'asc' }), ended);
  const events: Bus.PublishInput[] = [];
  for (const m of all) {
    if (m.type !== 'assistant' || m.time.completed !== undefined) continue;
    for (const part of m.content) {
      if (part.type !== 'tool') continue;
      if (part.state.status !== 'streaming' && part.state.status !== 'running') continue;
      events.push([
        SessionEvent.Tool.Failed,
        {
          sessionID: SESSION_ID,
          assistantMessageID: m.id,
          id: part.id,
          error: { type: 'aborted', message: `Tool execution interrupted: ${part.name}` },
          executed: part.executed === true,
        },
      ]);
    }
    events.push([
      SessionEvent.Step.Failed,
      { sessionID: SESSION_ID, assistantMessageID: m.id, error: { type: 'aborted', message: 'Step interrupted' } },
    ]);
  }
  events.push([
    SessionEvent.Execution.Interrupted,
    { sessionID: SESSION_ID, reason: 'user' },
    { commit: (seq) => host.store.release(SESSION_ID, seq) },
  ]);
  await host.run(host.bus.publishAll(events as [Bus.PublishInput, ...Bus.PublishInput[]]), ended);
}

/** Read the answer for prompt `id` by position: up to the next user or idle message. */
function extractAnswer(all: readonly SessionMessage.Info[], id: string): string | undefined {
  const at = all.findIndex((m) => m.id === id);
  if (at < 0) return undefined;
  const after = all.slice(at + 1);
  const stop = after.findIndex((m) => m.type === 'user' || m.type === 'idle');
  if (stop < 0) return undefined;
  const boundary = after[stop]!;
  if (boundary.type === 'idle' && boundary.outcome !== 'succeeded') {
    throw new restate.TerminalError(`unanswered: ${boundary.outcome}`);
  }
  const reply = after.slice(0, stop).findLast((m): m is SessionMessage.Assistant => m.type === 'assistant');
  return reply ? reply.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('') : '';
}

function ensureSession(host: BootedHost, options: OpenCodeOptions) {
  return host.session.get(SESSION_ID).pipe(
    Effect.catchIf(isNotFound, () =>
      host.session.create({
        id: SESSION_ID,
        location: { directory: SESSION_DIRECTORY as never },
        ...(options.model && { model: options.model as never }),
        ...(options.agent && { agent: options.agent as never }),
      }),
    ),
    Effect.asVoid,
  );
}

/** Sweep cut-off turns, ensure `ses_main`, submit `id` unless stored, and wait for its answer. */
function turn(host: BootedHost, id: SessionMessage.ID, message: string, options: OpenCodeOptions) {
  return Effect.scoped(
    Effect.gen(function* () {
      const done = yield* Queue.unbounded<void>();
      // Subscribe synchronously before sweeping/prompting so fast settlements cannot miss their bus wakeup.
      yield* host.bus
        .subscribe([
          SessionEvent.Execution.Succeeded,
          SessionEvent.Execution.Failed,
          SessionEvent.Execution.Interrupted,
        ])
        .pipe(
          Stream.filter((e) => e.data.sessionID === SESSION_ID),
          Stream.runForEach(() => Queue.offer(done, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* host.sweep;
      yield* ensureSession(host, options);
      if ((yield* host.session.message({ sessionID: SESSION_ID, messageID: id })) === undefined) {
        yield* host.session.prompt({ sessionID: SESSION_ID, id, text: message, delivery: 'queue', resume: true }).pipe(
          Effect.catchIf(
            (err) => isInboxConflict(err) || isPromptConflict(err),
            () => Effect.void,
          ),
        );
      }
      for (;;) {
        yield* host.session.wait(SESSION_ID);
        const answer = extractAnswer(yield* host.session.messages({ sessionID: SESSION_ID, order: 'asc' }), id);
        if (answer !== undefined) return answer;
        const active = yield* host.session.active;
        const inbox = yield* host.session.inbox(SESSION_ID);
        const suspended = yield* host.store.listSuspended();
        if (!active.has(SESSION_ID) && inbox.length === 0 && !suspended.includes(SESSION_ID)) {
          const retry = extractAnswer(yield* host.session.messages({ sessionID: SESSION_ID, order: 'asc' }), id);
          if (retry !== undefined) return retry;
          if (Option.isSome(yield* Queue.poll(done))) continue;
          if ((yield* host.session.active).has(SESSION_ID)) continue;
          throw new restate.TerminalError('unanswered: no active execution');
        }
        yield* Queue.take(done);
      }
    }),
  );
}

/** Run one retry-safe OpenCode turn and return the text of its final reply. */
export function ask(
  ctx: restate.SessionContext,
  options: OpenCodeOptions,
  message: string,
  askOptions?: AskOptions,
): Promise<string> {
  const id = `msg_${askOptions?.requestId ?? ctx.request.id}` as SessionMessage.ID;
  return ctx.stoppable(async (signal) => {
    if (signal.aborted && !(signal.reason instanceof restate.CancelledError)) throw signal.reason;
    const ocDb = database(ctx.db, DATABASE_NAME);
    if (signal.aborted) {
      // Fresh-cancelled key with no OpenCode tables yet: nothing is claimed or queued to interrupt.
      const existing = await ocDb.get("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1");
      if (existing === undefined) throw signal.reason;
    }
    const plugins = typeof options.plugins === 'function' ? options.plugins(ctx) : (options.plugins ?? []);
    const spans = new SpanTracker(ctx, signal);
    const host = await bootOpenCode(ocDb, {
      config: options.config,
      plugins: [...plugins, spans.plugin()],
      fetch: options.fetch,
      signal,
    });

    const stopped = Promise.withResolvers<never>();
    const onAbort = () => stopped.reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    let running: Promise<string> | undefined;
    try {
      if (signal.aborted) throw signal.reason;
      running = host.run(turn(host, id, message, options), { signal });
      running.catch(() => undefined);
      const answer = await Promise.race([running, stopped.promise]);
      await host.close();
      return answer;
    } catch (error) {
      if (!signal.aborted) {
        await host.close().catch(() => undefined);
        throw error;
      }
      if (signal.reason instanceof restate.CancelledError) {
        const endedSignal = ctx.request.attemptCompletedSignal;
        const ended = { signal: endedSignal };
        // Wait for an in-flight turn() to finish any DB commit before interrupting/releasing claims.
        if (running !== undefined) {
          await raceWithAbort(
            running.catch(() => undefined),
            endedSignal,
          );
        }
        if (!endedSignal.aborted) {
          // Cancellation: interrupt a running turn, or end a claimed one, so no later sweep resumes it.
          try {
            if (await host.run(host.session.interrupt(SESSION_ID), ended)) {
              await host.run(host.session.wait(SESSION_ID), ended);
            } else {
              await interruptClaimed(host, id, ended);
            }
          } catch {
            // Attempt ended while interrupting, or the session was already gone.
          }
        }
        await raceWithAbort(
          host.close().catch(() => undefined),
          endedSignal,
        );
      } else {
        // Attempt ended: store nothing, close without waiting, reject at once.
        void host.close().catch(() => undefined);
      }
      throw signal.reason;
    } finally {
      spans.close();
      signal.removeEventListener('abort', onAbort);
    }
  });
}

/** Read the session's stored messages oldest first without resuming any cut-off turn; `[]` if never written. */
export async function messages(ctx: restate.SessionContext, options: OpenCodeOptions = {}): Promise<OpenCodeMessage[]> {
  const host = await bootOpenCode(database(ctx.db, DATABASE_NAME), { config: options.config, fetch: options.fetch });
  try {
    return await host.run(host.session.messages({ sessionID: SESSION_ID, order: 'asc' }));
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  } finally {
    await host.close().catch(() => undefined);
  }
}
