// The spans of an OpenCode turn run through `withOpenCode` (rule T-41), on the
// unit host with the scripted model: each model request (OpenCode's step, from
// its `session.step.started` event to its response's end) is a span
// `model <provider>/<model id>`, each tool call (from its `execute.before`
// hook to its `execute.after` hook) a span `tool <name>`, in the order OpenCode
// runs them, beside each other under the span the closure runs in. One that
// fails ends with its error; one the attempt's end cut off ends "not ended" as
// the closure ends. They only observe: the turn is the same without them.
import { APICallError } from '@ai-sdk/provider';
import { beforeEach, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import type { Plugin } from '@opencode/plugin';
import { z } from 'zod';
import { withOpenCode } from '@restatedev/agents/opencode';
import { MODEL, script, scriptedPlugin, teller } from './fakes/opencode.ts';
import { bankDyingIn, endOf, objectOf, type Span, until } from './attempt.ts';

const books = restate.sessionObject({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});
const bank = restate.sessionObject({ name: 'opencode_spans', handlers: {} });

/** What the failing model request fails with. */
const FAILS = 'the scripted model refuses this request (400 Bad Request)';

/** `transfer` (the examples' tool, with their key), and `broken`, which throws. */
const toolsOf = (ctx: restate.SessionContext): Plugin.Plugin => ({
  id: 'spans.tools',
  async setup(plugin) {
    const transform = await plugin.tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'transfer',
        description: 'Move money.',
        input: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
        options: { codemode: false },
        execute: async (move) => {
          const idempotencyKey = `${ctx.request.id}:${JSON.stringify(move)}`;
          return { content: await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move) };
        },
      });
      editor.add({
        name: 'broken',
        description: 'Always fails.',
        input: z.object({}),
        options: { codemode: false },
        execute: async () => {
          throw new Error('the tool broke');
        },
      });
    });
    return () => transform.dispose();
  },
});

const opencode = withOpenCode({
  plugins: (ctx) => [scriptedPlugin, toolsOf(ctx)],
  config: { default_agent: 'build' },
  model: MODEL,
  agent: 'build',
});

const chat = (ctx: restate.SessionContext, message: string) => opencode(ctx, ({ ask }) => ask(message));

/** The teller, and for "break", a call of `broken`, then the tool's result. */
const replies: typeof script.reply = (request) => {
  const last = request.prompt.at(-1)!;
  const said = last.role === 'user' ? JSON.stringify(last.content) : '';
  if (said.includes('break')) return { call: { id: `call_broken_${Date.now()}`, name: 'broken', input: {} } };
  return teller(request);
};

beforeEach(() => {
  script.requests.length = 0;
  script.reply = replies;
  script.response = 'streams';
});

/** The names, parents and failures of `spans`, in the order they opened. */
const shown = (spans: Span[]) => spans.map(({ name, parent, failure }) => [name, parent ?? '-', failure ?? 'ok']);

const MODEL_SPAN = 'model scripted/scripted';

/** A teller turn, its spans recorded in `spans` if given: what the model, the books and the database saw. */
const tellerTurn = async (spans?: Span[]) => {
  script.requests.length = 0;
  const { object, calls, keptInTool } = bankDyingIn(bank, []);
  const kept: number[] = [];
  script.reply = (request) => {
    kept.push(object.open());
    return replies(request);
  };
  let commits = 0;
  const answer = await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'), {
    spans,
    onSync: async () => void commits++,
  }).result;
  return {
    answer,
    asked: script.requests.map((r) => [r.prompt.length, r.tools]),
    kept,
    keptInTool,
    calls: calls.map(([n, c]) => [n, c.idempotencyKey]),
    commits,
  };
};

describe('withOpenCode: spans', () => {
  it('[T-41] makes each model request a span `model <provider>/<model id>` and each tool call `tool <name>`, in the order OpenCode runs them', async () => {
    const { object, calls } = bankDyingIn(bank, []);
    const spans: Span[] = [];
    const answer = await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'), { spans }).result;
    expect(answer).toBe('Done: moved 5');
    expect(calls).toHaveLength(1);
    expect(shown(spans)).toEqual([
      [MODEL_SPAN, '-', 'ok'],
      ['tool transfer', '-', 'ok'],
      [MODEL_SPAN, '-', 'ok'],
    ]);
    // Each ended, the tool's call before the next model request.
    expect(spans.every((s) => endOf(s) !== undefined)).toBe(true);
    expect(endOf(spans[1]!)!).toBeLessThan(endOf(spans[2]!)!);
  }, 20_000);

  it('[T-41] puts the spans under the span the closure runs in; what a tool opens is beside its span, not under it', async () => {
    const { object } = bankDyingIn(bank, []);
    const spans: Span[] = [];
    await object.run('inv1', (ctx) => ctx.span('outer', () => chat(ctx, 'Please move 5 from 1 to 2')), { spans })
      .result;
    expect(spans.map((s) => [s.name, s.parent ?? '-'])).toEqual([
      ['outer', '-'],
      [MODEL_SPAN, 'outer'],
      ['tool transfer', 'outer'],
      [MODEL_SPAN, 'outer'],
    ]);
  }, 20_000);

  it("[T-41] a tool that throws: its span ends with the tool's error, and the turn goes on as OpenCode's does", async () => {
    const { object } = bankDyingIn(bank, []);
    const spans: Span[] = [];
    const answer = await object.run('inv1', (ctx) => chat(ctx, 'Please break it'), { spans }).result;
    expect(answer).toMatch(/^Done: /);
    expect(shown(spans)).toEqual([
      [MODEL_SPAN, '-', 'ok'],
      ['tool broken', '-', 'the tool broke'],
      [MODEL_SPAN, '-', 'ok'],
    ]);
  }, 20_000);

  it("[T-41] a model request that fails: its span ends with OpenCode's error, and ask rejects with `unanswered: failed`", async () => {
    const object = objectOf(bank, async () => undefined);
    script.reply = () => {
      throw new APICallError({
        message: FAILS,
        url: 'https://scripted.invalid/v1',
        requestBodyValues: {},
        statusCode: 400,
        isRetryable: false,
      });
    };
    const spans: Span[] = [];
    const run = object.run('inv1', (ctx) => chat(ctx, 'Hello'), { spans });
    await expect(run.result).rejects.toThrow('unanswered: failed');
    expect(spans.map((s) => s.name)).toEqual([MODEL_SPAN]);
    expect(spans[0]!.failure).toContain(FAILS);
  }, 20_000);

  it('[T-41] the attempt ends in a tool call: its span ends "not ended" as the closure ends; the retry shows the resumed turn', async () => {
    const { object, inTool } = bankDyingIn(bank, [1]);
    const spans: Span[] = [];
    const first = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'), { spans });
    await inTool(1);
    // OpenCode reports the response's end a moment after it runs the call.
    await until(() => endOf(spans[0]!) !== undefined, 'the model request’s span to end');
    first.kill();
    await first.result.catch(() => undefined);
    const firstAttempt = shown(spans);
    expect(firstAttempt).toEqual([
      [MODEL_SPAN, '-', 'ok'],
      ['tool transfer', '-', 'not ended'],
    ]);
    const retried: Span[] = [];
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'), { spans: retried }).result).toBe(
      'Done: moved 5',
    );
    // OpenCode asks the model to continue, which makes the cut-off call again, and then answers.
    expect(shown(retried)).toEqual([
      [MODEL_SPAN, '-', 'ok'],
      ['tool transfer', '-', 'ok'],
      [MODEL_SPAN, '-', 'ok'],
    ]);
  }, 20_000);

  it('[T-41] the turn is the same with the spans: the same model requests, calls, scopes and commits', async () => {
    const spans: Span[] = [];
    const withSpans = await tellerTurn(spans);
    expect(spans).toHaveLength(3);
    expect(withSpans).toEqual(await tellerTurn());
  }, 20_000);
});
