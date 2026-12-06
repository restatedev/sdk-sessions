// The spans of an OpenCode turn in Restate's attempt record, against a real
// Restate server: each model request and each tool call of a turn run through
// `withOpenCode` is a span, named for what it is, side by side under the span
// the closure runs in (none here): OpenCode's events and tool hooks open them
// and nothing runs inside them, so what a tool does (its call to another
// object, its statement's commit) is under no span; one that fails ends with
// its error. OpenCode's turn does not suspend (U-6): a tool that awaits its
// call in `ctx.suspendable` keeps the attempt, and its spans end in it. The
// model is scripted (no key, packages/agents/test/fakes/opencode.ts): what it
// asks for depends on the turn's message.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APICallError } from '@ai-sdk/provider';
import type { Plugin } from '@opencode/plugin';
import { z } from 'zod';
import * as restate from '@restatedev/sessions';
import { withOpenCode } from '@restatedev/agents/opencode';
import { MODEL, type Reply, type Request, script, scriptedPlugin } from '../../agents/test/fakes/opencode.ts';
import { attach, type Event, events, held, outcomes, resolveAwakeable, send, serve, skip, until } from './restate.ts';

/** What a failing model request fails with. */
const FAILS = 'the scripted model rejects this request (400 Bad Request)';

/** The text of the turn's user message, and how many tool results the request holds. */
function turnOf({ prompt }: Request) {
  const user = prompt.find((m) => m.role === 'user');
  const message = user === undefined || typeof user.content === 'string' ? '' : JSON.stringify(user.content);
  return { message, results: prompt.filter((m) => m.role === 'tool').length };
}

let calls = 0;
/** A tool call of `name`, under an id of its own. */
const call = (name: string): Reply => ({ call: { id: `call_${name}_${++calls}`, name, input: { sku: 'A7' } } });

/**
 * The scripted model `scripted/scripted`: for a message `sequence`, the tool `lookup`, then `note`, then the answer;
 * `broken`, the tool `broken`; `wait`, the tool `wait`; `fail`, a request that fails.
 */
function reply(request: Request): Reply {
  const { message, results } = turnOf(request);
  if (message.includes('fail')) {
    throw new APICallError({
      message: FAILS,
      url: 'https://scripted.invalid/v1',
      requestBodyValues: {},
      statusCode: 400,
      isRetryable: false,
    });
  }
  if (message.includes('sequence') && results === 0) return call('lookup');
  if (message.includes('sequence') && results === 1) return call('note');
  if ((message.includes('broken') || message.includes('wait')) && results === 0) {
    return call(message.includes('broken') ? 'broken' : 'wait');
  }
  return { text: `answered after ${results} tool results` };
}

const spanStock = restate.sessionObject({
  name: 'CodeSpanStock',
  handlers: { count: async (_ctx: restate.SessionContext, sku: string) => `${sku}: 7 in stock` },
});

const bySku = z.object({ sku: z.string() });

/** The tools, made with the invocation's `ctx`, keyed as the examples key them: the invocation and the input. */
const toolsOf = (ctx: restate.SessionContext): Plugin.Plugin => ({
  id: 'spans.tools',
  async setup(plugin) {
    const transform = await plugin.tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id);
      const add = (name: string, execute: (input: { sku: string }) => Promise<string>) =>
        editor.add({
          name,
          description: `The tool ${name}.`,
          input: bySku,
          options: { codemode: false },
          execute: async (input) => ({ content: await execute(input) }),
        });
      add('lookup', async ({ sku }) => {
        await sleep(300);
        const idempotencyKey = `${ctx.request.id}:${JSON.stringify({ sku })}`;
        return ctx.rpc(spanStock, 'main', { idempotencyKey }).count(sku);
      });
      add('note', async ({ sku }) => {
        await sleep(300);
        // A statement of the tool's own, on the object's database.
        await ctx.db.execute('INSERT INTO notes (sku) VALUES (?)', [sku]);
        return `noted ${sku}`;
      });
      add('broken', async () => {
        throw new Error('the tool broke');
      });
      add('wait', async ({ sku }) =>
        ctx.suspendable(() =>
          ctx.rpc<string>({
            service: 'CodeSpanHeld',
            key: ctx.key,
            handler: 'wait',
            input: null,
            idempotencyKey: `${ctx.request.id}:${JSON.stringify({ sku })}`,
          }),
        ),
      );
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

const spans = restate.sessionObject({
  name: 'CodeSpans',
  schema: ['CREATE TABLE notes (sku TEXT NOT NULL)'],
  handlers: {
    chat: async (ctx: restate.SessionContext, message: string) => opencode(ctx, ({ ask }) => ask(message)),
  },
});

const spanHeld = restate.object({
  name: 'CodeSpanHeld',
  handlers: {
    wait: async (ctx: restate.ObjectContext) => {
      const { id, promise } = ctx.awakeable<string>();
      held.set(`CodeSpanHeld/${ctx.key}`, id);
      return promise;
    },
  },
});

/** A span of the record: its name, its parent's name (`-` for none), its attempt, and how it ended. */
interface Shown {
  name: string;
  parent: string;
  attempt: number;
  ended: 'ok' | 'failed' | 'open';
  failure?: string;
}

/**
 * The spans of invocation `id`'s record, in the order they started; the actions nested under a span, as
 * `[action, span]`; and the actions that name as their parent a span that had already ended (`late`).
 */
async function spansOf(id: string): Promise<{ shown: Shown[]; nested: [string, string][]; late: string[] }> {
  const record: Event[] = await events(id);
  const byId = new Map<unknown, Shown>();
  const ended = new Set<unknown>();
  const nested: [string, string][] = [];
  const late: string[] = [];
  let attempt = 0;
  for (const event of record) {
    if (event.ty === 'AttemptStarted') attempt++;
    const parent = event.parent_span_id as number | undefined;
    if (parent !== undefined && parent !== 0 && ended.has(`${attempt}/${parent}`)) {
      late.push(JSON.stringify(event));
    }
    if (event.ty === 'ActionRecorded' && parent !== undefined && parent !== 0) {
      nested.push([String(event.name), byId.get(`${attempt}/${parent}`)?.name ?? '?']);
    }
    if (event.ty === 'SpanStarted') {
      byId.set(`${attempt}/${event.span_id as number}`, {
        name: String(event.name),
        parent: parent ? (byId.get(`${attempt}/${parent}`)?.name ?? '?') : '-',
        attempt,
        ended: 'open',
      });
    }
    if (event.ty === 'SpanEnded') {
      const key = `${attempt}/${event.span_id as number}`;
      ended.add(key);
      const span = byId.get(key);
      if (span !== undefined) {
        const result = event.result as { variant?: string; message?: string } | undefined;
        span.ended = result?.variant === 'failure' ? 'failed' : 'ok';
        if (result?.variant === 'failure') span.failure = result.message;
      }
    }
  }
  return { shown: [...byId.values()], nested, late };
}

const MODEL_SPAN = 'model scripted/scripted';

describe.skipIf(skip)("the spans of an OpenCode turn in Restate's record, against a Restate server", () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    script.reply = reply;
    script.response = 'streams';
    ({ close } = await serve([spans, spanStock, spanHeld]));
  });
  afterAll(async () => {
    await close?.();
  });

  it("[T-41] a turn of two tool rounds: a span per model request and tool call, in order, side by side; the tool's call to another object and its statement's commit under no span", async () => {
    const id = await send('CodeSpans/seq/chat', 'sequence');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'answered after 2 tool results' });
    const { shown, nested, late } = await spansOf(id);
    expect(shown.map((s) => [s.name, s.parent, s.ended])).toEqual([
      [MODEL_SPAN, '-', 'ok'],
      ['tool lookup', '-', 'ok'],
      [MODEL_SPAN, '-', 'ok'],
      ['tool note', '-', 'ok'],
      [MODEL_SPAN, '-', 'ok'],
    ]);
    expect(nested).toEqual([]);
    expect(late).toEqual([]);
  });

  it("[T-41] a tool that throws: its span ends with the tool's error; a model request that fails: its span ends with the provider's message, and the turn ends `unanswered: failed`", async () => {
    const broken = await send('CodeSpans/broken/chat', 'broken');
    expect(await attach(broken)).toMatchObject({ status: 200, body: 'answered after 1 tool results' });
    expect((await spansOf(broken)).shown.map((s) => [s.name, s.ended, s.failure])).toEqual([
      [MODEL_SPAN, 'ok', undefined],
      ['tool broken', 'failed', 'the tool broke'],
      [MODEL_SPAN, 'ok', undefined],
    ]);
    const failed = await send('CodeSpans/fail/chat', 'fail');
    const answer = await attach(failed);
    expect(answer.status).toBe(500);
    expect(answer.text).toContain('unanswered: failed');
    expect(answer.text).not.toContain(FAILS);
    const { shown } = await spansOf(failed);
    expect(shown.map((s) => [s.name, s.ended])).toEqual([[MODEL_SPAN, 'failed']]);
    expect(shown[0]!.failure).toContain(FAILS);
  });

  it('[T-41][U-6] a tool that awaits its call in ctx.suspendable: the turn does not suspend; its spans end in the one attempt', async () => {
    const id = await send('CodeSpans/wait/chat', 'wait');
    await until('the awakeable of CodeSpanHeld/wait', () => held.has('CodeSpanHeld/wait'));
    await sleep(500);
    await resolveAwakeable(held.get('CodeSpanHeld/wait')!, 'answered');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'answered after 1 tool results' });
    expect(await outcomes(id)).toEqual(['returned']);
    const { shown, nested, late } = await spansOf(id);
    expect(shown.map((s) => [s.attempt, s.name, s.ended])).toEqual([
      [1, MODEL_SPAN, 'ok'],
      [1, 'tool wait', 'ok'],
      [1, MODEL_SPAN, 'ok'],
    ]);
    expect(nested).toEqual([]);
    expect(late).toEqual([]);
  });
});
