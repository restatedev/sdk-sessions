// `withOpenCode`: OpenCode on a session object, configured once at module
// scope, and handed to each invocation's closure as `plugins`, `ask`,
// `messages` and the host. The host is booted on first use, on the key's
// database named `opencode`, as opencode/index.ts describes, and closed when
// the closure ends.
import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/sessions';
import { database } from '@restatedev/sessions/internal';
import { type Host, openOpenCode, type OpenOptions } from './db.ts';
import { spansOf } from './spans.ts';
import { stoppedBy } from './stop.ts';

/** The name of OpenCode's database beside `ctx.db`. */
const DATABASE = 'opencode';

/**
 * `withOpenCode`'s options: `openOpenCode`'s but `restart`, which the factory picks, and the session's. Its `machine`
 * (default `false`) is passed on to every boot: off, nothing of the machine reaches the model; never its credentials.
 */
export type OpenCodeOptions = Omit<OpenOptions, 'restart' | 'plugins'> & {
  /**
   * OpenCode plugins: models, tools, agents. A function is given the invocation's `ctx`, for tools that need it, and
   * is called once per invocation, before the closure runs. Plugins pushed in the closure are added.
   */
  plugins?: Plugin.Plugin[] | ((ctx: restate.SessionContext) => Plugin.Plugin[]);
  /** The session's model, as `session.create` takes it. */
  model?: { providerID: string; id: string };
  /** The session's agent. */
  agent?: string;
  /** The session id. Default `'ses_main'`. */
  session?: string;
};

/** `ask`'s options. */
export type AskOptions = {
  /** The message's id is `msg_` and this, as it is. Default: the invocation id (`ctx.request.id`). */
  requestId?: string;
};

/**
 * An OpenCode message, as far as this package reads one: OpenCode 2.4.5's client types do not reach here (its
 * `OpenCode.Interface` resolves to `any`), so the fields are named here. The message has OpenCode's other fields too.
 */
export interface OpenCodeMessage {
  readonly id: string;
  /** `user`, `assistant`, `idle` (a turn's end), ... */
  readonly type: string;
  /** A user message's text. */
  readonly text?: string;
  /** An assistant message's content. */
  readonly content?: readonly { readonly type: string; readonly text?: string }[];
  /** An idle marker's outcome: `succeeded`, ... */
  readonly outcome?: string;
  readonly [field: string]: unknown;
}

/** What an invocation's closure is handed. Everything in it is this invocation's, and ends with the closure. */
export type OpenCode = {
  /** This invocation's plugins, starting with the options' ones: push yours before the first `ask` or `host()`. */
  readonly plugins: Plugin.Plugin[];
  /**
   * Asks `message` in the session (created if missing) and returns the answer's text: the turn's last reply. The
   * prompt is submitted under the message id `msg_` + `options.requestId`, by default the invocation id, so a retry
   * finds it and waits for its turn, without submitting `message` again. To ask again in one invocation, pass another
   * `requestId`. A turn that does not succeed is a `TerminalError` (`unanswered: <OpenCode's outcome>`); a
   * cancellation interrupts it.
   */
  readonly ask: (message: string, options?: AskOptions) => Promise<string>;
  /**
   * The session's messages, oldest first, `[]` for a key never written. Read through a host booted with
   * `restart: 'none'`, which resumes no turn, unless this invocation has booted one for writing already. The boot
   * migrates the database `opencode`, so on a key never written it writes.
   */
  readonly messages: () => Promise<OpenCodeMessage[]>;
  /** OpenCode's host, booted for writing: the boot resumes a turn a crash cut off. `ask` uses the same one. */
  readonly host: () => Promise<Host>;
};

/**
 * Whether `call` succeeds: false if it fails with OpenCode's error `missing` (its 404 for a session or a message not
 * in the database), which is how it says one does not exist. Any other failure is rethrown.
 */
const found = (call: Promise<unknown>, missing: 'SessionNotFoundError' | 'MessageNotFoundError') =>
  call.then(
    () => true,
    (error: unknown) => {
      // oxlint-disable-next-line eslint/no-underscore-dangle -- OpenCode's (Effect's) name for an error's kind
      if (typeof error === 'object' && error !== null && '_tag' in error && error._tag === missing) return false;
      throw error;
    },
  );

/** The messages of session `sessionID`, oldest first. Once `signal` aborts, it calls the host no more. */
async function messagesOf(host: Host, sessionID: string, signal?: AbortSignal): Promise<OpenCodeMessage[]> {
  const all: OpenCodeMessage[] = [];
  for (let cursor: string | undefined; ;) {
    signal?.throwIfAborted();
    const page: { data: unknown[]; cursor: { next?: string } } = await host.call(
      host.client.message.list(cursor === undefined ? { sessionID, order: 'asc', limit: 50 } : { sessionID, cursor }),
    );
    all.push(...(page.data as OpenCodeMessage[]));
    cursor = page.cursor.next;
    if (cursor === undefined) return all;
  }
}

/** The messages of session `sessionID`, `[]` if there is none. */
async function sessionMessages(host: Host, sessionID: string): Promise<OpenCodeMessage[]> {
  // A key never written has no session: listing its messages throws.
  if (!(await found(host.call(host.client.session.get({ sessionID })), 'SessionNotFoundError'))) return [];
  return messagesOf(host, sessionID);
}

/** The text of a message's content. */
const textOf = (m: OpenCodeMessage) =>
  (m.content ?? []).flatMap((c) => (c.type === 'text' && c.text ? [c.text] : [])).join('');

/**
 * The answer of the turn of message `id`, once it has ended: its last reply before the turn's idle marker. Once
 * `signal` aborts (the wait was abandoned), it calls the host no more.
 */
export async function answerOf(host: Host, sessionID: string, id: string, signal?: AbortSignal): Promise<string> {
  for (;;) {
    signal?.throwIfAborted();
    await host.call(host.client.session.wait({ sessionID }));
    const all = await messagesOf(host, sessionID, signal);
    // Never another turn's answer: a message not in the session is a retryable failure, as OpenCode's own read of
    // a missing message is.
    const at = all.findIndex((m) => m.id === id);
    if (at < 0) throw new Error(`message ${id} is not in the session`);
    const after = all.slice(at + 1);
    const idle = after.find((m) => m.type === 'idle');
    if (idle) {
      if (idle.outcome !== 'succeeded') throw new restate.TerminalError(`unanswered: ${idle.outcome}`);
      // A turn that ended with no reply answers nothing.
      const answer = after.slice(0, after.indexOf(idle)).findLast((m) => m.type === 'assistant');
      return answer ? textOf(answer) : '';
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * OpenCode on the key's database `opencode`, for each invocation's closure:
 *
 *   const opencode = withOpenCode({
 *     config: { default_agent: 'build' },
 *     model,
 *     agent: 'build',
 *     plugins: (ctx) => [tools(ctx)],
 *   });
 *
 *   chat: (ctx, message: string) => opencode(ctx, ({ ask }) => ask(message)),
 *   history: (ctx) => opencode(ctx, ({ messages }) => messages()),
 *
 * The closure gets `plugins`, `ask`, `messages` and `host` (see `OpenCode`); a plugin decided per call is pushed onto
 * its `plugins`. Nothing is booted until one of them is used, and what was booted is closed when the closure ends,
 * however it ends. Each model request and tool call of a turn is a span of the invocation (spans.ts). A view cannot
 * use it: OpenCode's database is a handler's only, and the boot migrates it.
 */
export function withOpenCode(options: OpenCodeOptions = {}) {
  const { model, agent, session = 'ses_main', plugins: given = [], ...open } = options;
  return async <T>(ctx: restate.SessionContext, work: (opencode: OpenCode) => T | Promise<T>): Promise<T> => {
    const plugins = typeof given === 'function' ? [...given(ctx)] : [...given];
    let ended = false;
    let writer: Promise<Host> | undefined;
    const spans = spansOf(ctx);
    const live = () => {
      if (ended) throw new Error('withOpenCode: this invocation has ended; use it inside its closure');
    };
    const host = async () => {
      live();
      writer ??= openOpenCode(database(ctx.db, DATABASE), { ...open, plugins: [...plugins, spans.plugin] });
      return writer;
    };
    const opencode: OpenCode = {
      plugins,
      host,
      messages: async () => {
        live();
        if (writer !== undefined) return sessionMessages(await writer, session);
        // `restart: 'none'`: a read must not resume a turn, which would ask the model.
        const reader = await openOpenCode(database(ctx.db, DATABASE), { ...open, plugins, restart: 'none' });
        try {
          return await sessionMessages(reader, session);
        } finally {
          await reader.close();
        }
      },
      ask: async (message, asked) => {
        live();
        const booted = await host();
        // The boot resumes a turn a crash cut off. Wait for its sweep before prompting.
        await booted.swept;
        const { session: sessions } = booted.client;
        if (!(await found(booted.call(sessions.get({ sessionID: session })), 'SessionNotFoundError'))) {
          await booted.call(sessions.create({ id: session, ...(model && { model }), ...(agent && { agent }) }));
        }
        // The request id is the same on every attempt: a retry finds this message and waits for its turn.
        const id = `msg_${asked?.requestId ?? ctx.request.id}`;
        if (
          !(await found(
            booted.call(sessions.message.get({ sessionID: session, messageID: id })),
            'MessageNotFoundError',
          ))
        ) {
          await booted.call(
            sessions.prompt({ sessionID: session, id, text: message, delivery: 'queue', resume: true }),
          );
        }
        // Keeps the whole turn alive. A cancellation interrupts the turn. Once the wait has ended, however it ended
        // (stopped, or the attempt's end), its polling stops.
        const abandoned = new AbortController();
        try {
          return await stoppedBy(ctx, booted, session, () => answerOf(booted, session, id, abandoned.signal));
        } finally {
          abandoned.abort();
        }
      },
    };
    const end = async () => {
      ended = true;
      spans.end();
      const booted = await writer?.catch(() => undefined);
      await booted?.close();
    };
    let result: T;
    try {
      result = await work(opencode);
    } catch (error) {
      // The closure's error is the invocation's: a close that fails too does not replace it.
      await end().catch(() => undefined);
      throw error;
    }
    await end();
    return result;
  };
}
