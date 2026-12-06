// Test only: what the slow services' scripted models (test/slow.ts,
// test/slow-langgraph.ts, test/slow-opencode.ts) share:
// a request that takes a given number of seconds to answer, and the record
// of every request of this process, which a service's `asked` handler
// returns. A request ends at once when the framework hands the model an
// abort signal and it aborts; without one, nothing stops it: a cancellation
// of its invocation included.
//
// With SLOW_TOOL_SECONDS set, a turn whose message is "First" has a tool
// round: the model's first request answers with a call of the tool `nap`
// (after its seconds, as any request), the tool calls the handler `nap` of
// the service's tool object (`napper`), which takes SLOW_TOOL_SECONDS, and
// the model's next request answers the tool's result. Any other message is
// answered directly. With SLOW_TOOL_SUSPENDS=1 beside it, the tool awaits
// its call in `ctx.suspendable` (`napping`): it only waits on Restate, and
// its scope stops keeping the attempt alive meanwhile.
//
// With SLOW_WORK_SECONDS set instead, the tool calls nothing: it works for so
// long itself (`work`), and ends at once if the signal its framework hands it
// aborts. Each run of the work is recorded beside the requests, as `(work)`.
//
// The environment gives a service's defaults. A turn may give its own instead
// (`Turn`, the input of a service's `chat` as an object rather than a string),
// so that one process serves turns of every kind one after another, as the
// suite against a real Restate server (packages/e2e/turns.ts) runs them; a
// turn may also make the model fail (`fails`). Each record names the key of
// the turn it is for, and each attempt of `chat` is counted by its invocation
// (`attempts`), which a service's `attempts` handler returns.
import { performance } from 'node:perf_hooks';
import * as restate from '@restatedev/sessions';

/**
 * A request the scripted model got: the text of its last message, how many
 * messages of the user it held, and when it began and ended (ms since the
 * process started). A run of a tool's own work is one too, as `(work)`.
 */
export interface Asked {
  text: string;
  /** The key of the turn it is for, when the service gave it. */
  key?: string;
  /** The user's messages in the request: two where the one before was not answered, say. None for a tool's work. */
  users: number;
  began: number;
  /** Absent while the request is out. */
  ended?: number;
  /** How it ended; absent while it is out. */
  how?: 'answered' | 'aborted';
}

/** The requests the model got in this process, in order. */
export const asked: Asked[] = [];

/** The attempts of each invocation of a service's `chat` in this process, by invocation id. */
export const attempts: Record<string, number> = {};

/**
 * Count an attempt of the invocation `id` of `turn`. With `turn.retryAfter`,
 * the invocation's first attempt then fails, before the turn, with a
 * retryable error whose retry delay is that many seconds (S-33), so that the
 * invocation waits between two attempts as long.
 */
export const attempted = (id: string, turn: Turn) => {
  attempts[id] = (attempts[id] ?? 0) + 1;
  if (turn.retryAfter !== undefined && attempts[id] === 1) {
    throw Object.assign(new Error('the first attempt fails, to be retried'), { retryAfter: turn.retryAfter * 1000 });
  }
};

/**
 * A turn as `chat` takes it, when not a plain message: its text, and what it
 * gives instead of the environment's defaults (SLOW_SECONDS and the rest);
 * `keepAlive: false` is NO_KEEPALIVE=1 (pi only), `fails` makes every
 * model request of the turn fail, after its seconds, with `FAILS`
 * (`refuses`, LangGraph only: with `FAILS` and that HTTP status, as a
 * provider's SDK puts it on its error, `status`), and
 * `retryAfter` fails the invocation's first attempt (`attempted`);
 * `holds` makes the closure, once `ask` returned, wait with no scope open
 * until the test releases it, and then make two database calls before it
 * returns (`holdAfterAsk`). `model` names the model of the factory's agent
 * (`slow` by default; `brisk` starts each answer with `brisk: `), which pi
 * applies only to a conversation it creates; `configures` makes the closure
 * first configure the existing conversation with that model, through pi's
 * `configure` on the root; and `again` asks `again`'s text in a second
 * closure, of a second factory, after the first closure's `ask`. `requestId`
 * and `againId` are the two asks' request ids (by default the invocation id).
 * `model` and `configures` are pi's only. With `partial` (OpenCode only), a
 * request's response streams that text at once, before its reply.
 */
export interface Turn extends Napping {
  text: string;
  model?: 'slow' | 'brisk';
  configures?: boolean;
  again?: string;
  requestId?: string;
  againId?: string;
  seconds?: number;
  toolSeconds?: number;
  workSeconds?: number;
  keepAlive?: boolean;
  fails?: boolean;
  refuses?: number;
  retryAfter?: number;
  holds?: boolean;
  partial?: string;
}

/**
 * What the closure of each key's held turn (`Turn.holds`) did: `returned`
 * once `ask` returned and the closure waits, then `after`, how each of its
 * two database calls after the release ended (`ok`, or the name of the error).
 * A service's `held` handler returns it, and its `release` handler lets a key's
 * closure go on.
 */
export const held: Record<string, { returned: boolean; after?: string[] }> = {};
const releases = new Map<string, () => void>();

/** Let the held closure of `key` go on. */
export const release = (key: string) => {
  releases.get(key)?.();
  releases.delete(key);
};

/** The closure of a held turn after `ask` returned: wait, with no scope open, until released; then two `ctx.db` calls. */
export async function holdAfterAsk(ctx: restate.SessionContext): Promise<void> {
  const record: (typeof held)[string] = { returned: true };
  const released = new Promise<void>((resolve) => releases.set(ctx.key, resolve));
  held[ctx.key] = record;
  await released;
  const after: string[] = [];
  for (let i = 0; i < 2; i++) {
    after.push(
      await ctx.db.values('SELECT 1').then(
        () => 'ok',
        (error: unknown) => (error as Error).name,
      ),
    );
  }
  record.after = after;
}

/** `input` as a turn: a plain message takes every default. */
export const turnOf = (input: string | Turn): Turn => (typeof input === 'string' ? { text: input } : input);

/** What a failing model request fails with: an error a provider would not have retried (no status of a transient failure). */
export const FAILS = 'the scripted model rejects this request (400 Bad Request)';

/** How long the model takes to answer, in seconds. */
export const slowSeconds = () => Number(process.env.SLOW_SECONDS ?? 75);

/** How long the tool's call takes, in seconds: none without SLOW_TOOL_SECONDS, when no turn has a tool round. */
export const slowToolSeconds = (): number | undefined =>
  process.env.SLOW_TOOL_SECONDS === undefined ? undefined : Number(process.env.SLOW_TOOL_SECONDS);

/** Whether the tool awaits its call in `ctx.suspendable`: SLOW_TOOL_SUSPENDS=1. */
export const slowToolSuspends = () => process.env.SLOW_TOOL_SUSPENDS === '1';

/**
 * How the tool's call is made, beside SLOW_TOOL_SECONDS: awaited in
 * `ctx.suspendable` (`suspends`), and with `aroundSeconds` of the tool's own
 * work before the call and after it, for a test.
 */
export interface Napping {
  suspends?: boolean;
  aroundSeconds?: number;
}

/**
 * The tool's call `nap()`, made as `how` says, its own work (if any) taking
 * the tool's `signal`: the call's answer.
 */
export async function napping(
  ctx: restate.SessionContext,
  nap: () => Promise<string>,
  { suspends = false, aroundSeconds }: Napping,
  signal?: AbortSignal,
): Promise<string> {
  if (aroundSeconds !== undefined) await work(aroundSeconds, signal);
  const napped = suspends ? await ctx.suspendable(nap) : await nap();
  if (aroundSeconds !== undefined) await work(aroundSeconds, signal);
  return napped;
}

/** How long the tool works itself, calling nothing, in seconds: none without SLOW_WORK_SECONDS. */
export const slowWorkSeconds = (): number | undefined =>
  process.env.SLOW_WORK_SECONDS === undefined ? undefined : Number(process.env.SLOW_WORK_SECONDS);

/**
 * Whether a request whose last message says `text` answers with the tool's
 * call: a turn's "First", with a tool round (the tool's call takes
 * `toolSeconds`, or its own work does).
 */
export const callsTool = (text: string, toolSeconds: number | undefined) =>
  toolSeconds !== undefined && /\bFirst\b/.test(text);

/** The tool's description, as each framework declares it. */
export const NAP = 'Waits a while.';

/**
 * The tool object of a service, `<service>Tool`: its handler `nap` waits
 * `seconds`, stoppable, so that a cancellation of its invocation ends it at
 * once, as cancelled.
 */
export const napper = <P extends string>(name: P) =>
  restate.sessionObject({
    name,
    handlers: {
      nap: async (ctx, seconds: number) => {
        await ctx.stoppable(
          (signal) =>
            new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, seconds * 1000);
              const abort = () => {
                clearTimeout(timer);
                reject(signal.reason as Error);
              };
              if (signal.aborted) abort();
              else signal.addEventListener('abort', abort, { once: true });
            }),
        );
        return `Napped ${seconds} s`;
      },
    },
  });

const now = () => Math.round(performance.now());

/**
 * A request whose last message says `text`, of `users` messages of the
 * user, answered after `seconds`: the answer's text, which says which
 * request of the process it was. Aborted by `signal`, it is recorded as such
 * at once and rejects with the signal's reason, as a provider's request does.
 */
export async function slowAnswer(
  { text, users, key }: { text: string; users: number; key?: string },
  seconds: number,
  signal?: AbortSignal,
): Promise<string> {
  const n = await recorded({ text, users, key }, seconds, signal);
  return `Answered after ${seconds} s (request ${n} of this process)`;
}

/**
 * A tool's own work, `seconds` long, recorded as `(work)`: it ends at once,
 * recorded as aborted, rejecting with the reason, when `signal` (the one the
 * framework hands the tool) aborts.
 */
export async function work(seconds: number, signal?: AbortSignal, key?: string): Promise<string> {
  await recorded({ text: '(work)', users: 0, key }, seconds, signal);
  return `Worked ${seconds} s`;
}

/** A record of `asked`, out for `seconds` unless `signal` aborts first: its number in the process. */
async function recorded(
  { text, users, key }: { text: string; users: number; key?: string },
  seconds: number,
  signal?: AbortSignal,
): Promise<number> {
  const request: Asked = { text, ...(key === undefined ? {} : { key }), users, began: now() };
  asked.push(request);
  const n = asked.length;
  const ended = (how: Asked['how']) => {
    request.ended = now();
    request.how = how;
  };
  if (signal?.aborted) {
    ended('aborted');
    throw signal.reason;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, seconds * 1000);
    const abort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
  }).catch((error: unknown) => {
    ended('aborted');
    throw error;
  });
  ended('answered');
  return n;
}
