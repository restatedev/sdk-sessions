// Test only: a plain session object running OpenCode natively through the
// integration's entry (@restatedev/agents/opencode), shaped as the example
// (examples/basic/opencode.ts) is: OpenCode booted in the handler on a
// database of the key's own, a turn once per invocation, submitted under a
// message id of the request's own and waited for, the boot resuming a turn a
// crash cut off, and the whole wait kept alive and stoppable (`stoppedBy`):
// `withOpenCode`'s `ask`. Its model
// (fakes/opencode.ts's scripted one) takes SLOW_SECONDS (default 75) to
// answer: one model request a turn, but with SLOW_TOOL_SECONDS, when "First"
// has a tool round (fakes/slow.ts): the tool `nap` calls `SlowOpenCodeTool`
// with the example's idempotency key, in `ctx.suspendable` with
// SLOW_TOOL_SUSPENDS=1 (which changes nothing here: the turn's scope is not
// one it stops); with SLOW_WORK_SECONDS, `nap` works itself instead, stopped
// by its context's signal.
//
//   PORT=9184 SLOW_SECONDS=75 node test/slow-opencode.ts    # from packages/agents; register it with Restate
//   curl localhost:8080/SlowOpenCode/k1/chat --json '"Hello"'
//   curl -X POST localhost:8080/SlowOpenCode/other/asked    # another key: `asked` waits behind a turn of its own key
//
// Served on PORT when run as main (`serveIfMain`, whose default port is
// 9080: give PORT). Each answer says which request of this process it was;
// `asked` lists every request of the process (fakes/slow.ts), OpenCode's
// title requests apart. Its response has not started until its answer is
// there (the fake's `waits`), as a provider's that is slow to send its
// headers: OpenCode 2.4.5 hands such a request no signal, and it gets only
// that of the fetch it is made with, through the host (`scriptedFetch` plays
// the provider's endpoint), which the handler's wait aborts (`stoppedBy`:
// the session's interrupt and the host's abort on a cancellation, the
// host's close on the attempt's end), as the example's does. When OpenCode
// resumes a turn whose tool call a restart interrupted, the model calls the
// tool again, under a new id, as a model does. `chat` also takes a turn of
// its own settings (`Turn`, fakes/slow.ts), `attempts` counts the attempts of
// each invocation of `chat`, `held` and `release` show and end the wait of a
// turn held after `ask` returned (`Turn.holds`), and `history` reads the
// session through the factory's `messages()`, as `{ role, text }` (`user`,
// `assistant`, ...). Its model is `scripted/scripted`: a request's span is
// `model scripted/scripted`.
import { randomUUID } from 'node:crypto';
import * as restate from '@restatedev/sessions';
import { APICallError, type LanguageModelV3Message } from '@ai-sdk/provider';
import type { Plugin } from '@opencode/plugin';
import { z } from 'zod';
import { serveIfMain } from '@restatedev/sessions/test/faults';
import { type OpenCodeMessage, withOpenCode } from '@restatedev/agents/opencode';
import { CONTINUE, MODEL, script, scriptedFetch, scriptedPlugin, textOf } from './fakes/opencode.ts';
import {
  asked,
  attempted,
  attempts,
  callsTool,
  FAILS,
  held,
  holdAfterAsk,
  NAP,
  napper,
  type Napping,
  napping,
  release,
  slowAnswer,
  slowSeconds,
  slowToolSeconds,
  slowToolSuspends,
  slowWorkSeconds,
  type Turn,
  turnOf,
  work,
} from './fakes/slow.ts';

export const slowOpenCodeTool = napper('SlowOpenCodeTool');

/**
 * The tools, as an OpenCode plugin: none of OpenCode's own, as in the
 * example, and `nap`, which calls `SlowOpenCodeTool` for `toolSeconds` as
 * `how` says, or works `workSeconds` itself (taking its context's signal
 * unless `heeds` is false). The scripted model tells a turn's request from
 * OpenCode's title request by the tools it offers.
 */
const tools = (
  ctx: restate.SessionContext,
  toolSeconds = 0,
  workSeconds: number | undefined,
  heeds: boolean,
  how: Napping,
): Plugin.Plugin => ({
  id: 'slow.tools',
  async setup(plugin) {
    const transform = await plugin.tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'nap',
        description: NAP,
        input: z.object({ for: z.string() }),
        options: { codemode: false },
        execute: async (input, { signal }) => ({
          content:
            workSeconds !== undefined
              ? await work(workSeconds, heeds ? signal : undefined, ctx.key)
              : await napping(
                  ctx,
                  () =>
                    // The examples' key: what a call made again after a crash keeps (the invocation, the input).
                    ctx
                      .rpc(slowOpenCodeTool, ctx.key, { idempotencyKey: `${ctx.request.id}:${JSON.stringify(input)}` })
                      .nap(toolSeconds),
                  how,
                  signal,
                ),
        }),
      });
    });
    return () => transform.dispose();
  },
});

/** A tool result of a call a restart interrupted. */
const INTERRUPTED = /interrupted/i;

/**
 * Whether `prompt` is OpenCode resuming a turn whose last tool call a restart
 * interrupted: its last message asks to continue, and the last tool result
 * says so.
 */
const resumesCut = (prompt: LanguageModelV3Message[]) =>
  CONTINUE.test(textOf(prompt.at(-1)!)) &&
  INTERRUPTED.test(textOf(prompt.findLast((m) => m.role === 'tool') ?? { role: 'tool', content: [] }));

/** Answer `message` (then `again`, if given), as the example's `chat` does. */
export async function answer(
  ctx: restate.SessionContext,
  message: string,
  {
    seconds = slowSeconds(),
    toolSeconds = slowToolSeconds(),
    workSeconds = slowWorkSeconds(),
    heeds = true,
    response = 'waits',
    fails = false,
    suspends = slowToolSuspends(),
    aroundSeconds,
    partial,
    holds = false,
    again,
    requestId,
    againId,
  }: {
    seconds?: number;
    toolSeconds?: number;
    workSeconds?: number;
    heeds?: boolean;
    response?: (typeof script)['response'];
    fails?: boolean;
    partial?: string;
    holds?: boolean;
    again?: string;
    requestId?: string;
    againId?: string;
  } & Napping = {},
) {
  // A reply begun streams at once, so its response has started: `streams`.
  script.response = partial === undefined ? response : 'streams';
  script.lead = partial;
  // The process's one scripted model answers slowly: the text of each request's last message, or the tool's call.
  script.reply = async ({ prompt }, signal) => {
    const users = prompt.filter((m) => m.role === 'user').length;
    const last = prompt.at(-1)!;
    const said = await slowAnswer({ text: textOf(last), users, key: ctx.key }, seconds, signal);
    // As a provider's SDK fails a request the provider refused: a 400, which no retry would change.
    if (fails) {
      throw new APICallError({
        message: FAILS,
        url: 'https://scripted.invalid/v1',
        requestBodyValues: {},
        statusCode: 400,
        isRetryable: false,
      });
    }
    const round = toolSeconds ?? workSeconds;
    if (last.role === 'user' && (callsTool(textOf(last), round) || (round !== undefined && resumesCut(prompt)))) {
      // A new id each call, in every process: a call made again after a restart is a new call.
      return { call: { id: `call_nap_${randomUUID()}`, name: 'nap', input: { for: 'a while' } } };
    }
    return { text: said };
  };
  // The tool takes this call's options (`toolSeconds`, `heeds`), so the factory is made here, not at module scope.
  const opencode = withOpenCode({
    plugins: [scriptedPlugin],
    config: { default_agent: 'build' },
    fetch: scriptedFetch,
    model: MODEL,
    agent: 'build',
  });
  const answered = await opencode(ctx, async ({ ask, plugins }) => {
    plugins.push(tools(ctx, toolSeconds, workSeconds, heeds, { suspends, aroundSeconds }));
    const reply = await ask(message, { requestId });
    // Outside any scope: a cancellation that comes now is owed to the closure's next database call.
    if (holds) await holdAfterAsk(ctx);
    return reply;
  });
  if (again === undefined) return answered;
  // A second closure, of a second factory, in the same invocation.
  const second = withOpenCode({
    plugins: [scriptedPlugin],
    config: { default_agent: 'build' },
    fetch: scriptedFetch,
    model: MODEL,
    agent: 'build',
  });
  return second(ctx, ({ ask, plugins }) => {
    plugins.push(tools(ctx, toolSeconds, workSeconds, heeds, { suspends, aroundSeconds }));
    return ask(again, { requestId: againId });
  });
}

/** Reads only: `messages()` resumes nothing, so the model is never asked. */
const reader = withOpenCode({
  plugins: [scriptedPlugin],
  config: { default_agent: 'build' },
  fetch: scriptedFetch,
  model: MODEL,
  agent: 'build',
});

/** A message's text: a user's, or an assistant's content. */
const textOfMessage = (m: OpenCodeMessage) =>
  m.text ?? (m.content ?? []).flatMap((c) => (c.type === 'text' && c.text ? [c.text] : [])).join('');

/** A turn: `input` answered once per invocation, each attempt counted. */
export async function chat(ctx: restate.SessionContext, input: string | Turn) {
  const turn = turnOf(input);
  attempted(ctx.request.id, turn);
  const { text, ...options } = turn;
  return answer(ctx, text, options);
}

/** The session, read through the factory's `messages()`. A handler, not a view: the boot migrates the database. */
export const history = (ctx: restate.SessionContext) =>
  reader(ctx, async ({ messages }) => (await messages()).map((m) => ({ role: m.type, text: textOfMessage(m) })));

export const slowOpenCode = restate.sessionObject({
  name: 'SlowOpenCode',
  handlers: {
    chat,
    // A handler, as the turn is; it reads this process's record, not the key's database.
    asked: async () => asked,
    attempts: async () => attempts,
    held: async () => held,
    /** Let the held turn of the key `key` go on (`Turn.holds`): called on another key, as `asked` is. */
    release: async (_ctx: restate.SessionContext, key: string) => release(key),
    history,
  },
});

serveIfMain(import.meta, [slowOpenCode, slowOpenCodeTool]);
