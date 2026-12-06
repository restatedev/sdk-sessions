// OpenCode natively on a plain session object, with only its integration
// (@restatedev/agents/opencode): a turn whose attempt dies in a tool
// call is finished by the next attempt of the same invocation. OpenCode
// resumes a cut-off turn by asking the model to continue (the cut-off call
// failed as interrupted): the model is asked again, and makes the call again
// under a new id. A second message continues
// OpenCode's session. A view cannot read it through OpenCode: the database
// OpenCode needs is a handler's only. `withOpenCode` does the turn for each
// invocation's closure, reads the session without resuming a turn, and closes
// what it booted however the closure ends.
import { beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import * as restate from '@restatedev/sessions';
import type { Plugin } from '@opencode/plugin';
import { Effect } from 'effect';
import { APICallError } from '@ai-sdk/provider';
import { z } from 'zod';
import { AttemptShutDown } from '@restatedev/sessions/internal';
import { database, type Host, type OpenCode, openOpenCode, stoppedBy, withOpenCode } from '@restatedev/agents/opencode';
import { answerOf } from '../src/opencode/factory.ts';
import {
  CONTINUE,
  MODEL,
  type Request,
  script,
  scriptedPlugin,
  teller,
  textOf as fakeTextOf,
} from './fakes/opencode.ts';
import { bankDyingIn, endOf, objectOf, type Span, until } from './attempt.ts';
import type * as Db from '../src/opencode/db.ts';

/**
 * Every host booted in this file, as `openOpenCode` boots it (a pass-through): its `restart`, and its `close`
 * spied. With `failCall` set to n, a host's nth call fails with `failure`, as a read that throws.
 */
const hosts = vi.hoisted(() => ({
  all: [] as { restart: string | undefined; close: MockInstance }[],
  failCall: undefined as number | undefined,
  failure: new Error('the read failed'),
}));
vi.mock('../src/opencode/db.ts', async (importOriginal) => {
  const db = await importOriginal<typeof Db>();
  const passThrough: typeof db.openOpenCode = async (on, options) => {
    const host = await db.openOpenCode(on, options);
    hosts.all.push({ restart: options?.restart, close: vi.spyOn(host, 'close') });
    const failing = hosts.failCall;
    if (failing !== undefined) {
      const call = host.call.bind(host);
      let calls = 0;
      host.call = (effect) => (++calls === failing ? Promise.reject(hosts.failure) : call(effect));
    }
    return host;
  };
  return { ...db, openOpenCode: passThrough };
});

const books = restate.sessionObject({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});
const bank = restate.sessionObject({ name: 'opencode_bank', handlers: {} });

const SESSION = 'ses_main' as never;

/** An OpenCode message, as far as a turn's outcome goes. */
interface Message {
  id: string;
  type: string;
  outcome?: string;
  text?: string;
  content?: { type: string; text?: string }[];
}

/** The session's messages, oldest first. */
async function messagesOf(host: Host): Promise<Message[]> {
  const all: Message[] = [];
  for (let cursor: string | undefined; ;) {
    const page: { data: unknown[]; cursor: { next?: string } } = await host.call(
      host.client.message.list(
        cursor === undefined ? { sessionID: SESSION, order: 'asc', limit: 50 } : { sessionID: SESSION, cursor },
      ),
    );
    all.push(...(page.data as Message[]));
    cursor = page.cursor.next;
    if (cursor === undefined) return all;
  }
}

const textOf = (m: Message) => (m.content ?? []).flatMap((c) => (c.type === 'text' && c.text ? [c.text] : [])).join('');

/** A host whose session holds `messages`, and is idle. */
const holding = (messages: Message[]) =>
  ({
    call: (value: unknown) => value,
    client: {
      session: { wait: () => Promise.resolve() },
      message: { list: () => Promise.resolve({ data: messages, cursor: {} }) },
    },
  }) as unknown as Host;
const reply = (id: string, text: string): Message => ({ id, type: 'assistant', content: [{ type: 'text', text }] });
const idleMarker = (id: string): Message => ({ id, type: 'idle', outcome: 'succeeded' });

/** The tools, as an OpenCode plugin: `transfer`, which calls the books through `ctx`. */
const toolsOf = (ctx: restate.SessionContext): Plugin.Plugin => ({
  id: 'bank.tools',
  async setup(plugin) {
    const transform = await plugin.tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'transfer',
        description: 'Move money.',
        input: z.object({ from: z.number(), to: z.number(), amount: z.number(), retryOf: z.string().optional() }),
        options: { codemode: false },
        // The examples' key: the invocation and the call's input, which a call made again after a crash keeps.
        execute: async ({ from, to, amount }) => {
          const move = { from, to, amount };
          const idempotencyKey = `${ctx.request.id}:${JSON.stringify(move)}`;
          return { content: await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move) };
        },
      });
    });
    return () => transform.dispose();
  },
});

/** The examples' tool, as docs/opencode-teller.ts writes it, its key the invocation and the input. */
const examplesTools = (ctx: restate.SessionContext): Plugin.Plugin => ({
  id: 'teller.tools',
  async setup(plugin) {
    const transform = await plugin.tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'transfer',
        description: 'Move an amount of money from one account to another.',
        input: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
        options: { codemode: false },
        execute: async (move) => {
          const idempotencyKey = `${ctx.request.id}:${JSON.stringify(move)}`;
          return { content: await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move) };
        },
      });
    });
    return () => transform.dispose();
  },
});

/** An `audit` tool, as an OpenCode plugin that only adds it: it notes the request it ran in, in `audits`. */
const auditOf = (ctx: restate.SessionContext, audits: string[]): Plugin.Plugin => ({
  id: 'bank.audit',
  async setup(plugin) {
    const transform = await plugin.tool.transform((editor) => {
      editor.add({
        name: 'audit',
        description: 'Audit the books.',
        input: z.object({}),
        options: { codemode: false },
        execute: async () => {
          audits.push(ctx.request.id);
          return { content: 'audited' };
        },
      });
    });
    return () => transform.dispose();
  },
});

/** The answer of message `id`'s turn, once it has ended: the test's own wait, for `stoppedBy`. */
async function answered(host: Host, id: string): Promise<string> {
  for (;;) {
    await host.call(host.client.session.wait({ sessionID: SESSION }));
    const all = await messagesOf(host);
    const at = all.findIndex((m) => m.id === id);
    if (at < 0) throw new Error(`message ${id} is not in the session`);
    const after = all.slice(at + 1);
    const idle = after.findIndex((m) => m.type === 'idle');
    if (idle >= 0) return textOf(after.slice(0, idle).findLast((m) => m.type === 'assistant')!);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A turn of OpenCode for `message`, once per invocation, with the pieces (`openOpenCode`, `database`, `stoppedBy`). */
async function turn(ctx: restate.SessionContext, message: string) {
  const host = await openOpenCode(database(ctx.db, 'opencode'), {
    plugins: [scriptedPlugin, toolsOf(ctx)],
    config: { default_agent: 'build' },
  });
  try {
    // A turn a crash cut off is resumed by the boot: once the sweep is done, it has started.
    await host.swept;
    const exists = await host.call(host.client.session.get({ sessionID: SESSION })).then(
      () => true,
      () => false,
    );
    if (!exists) {
      await host.call(host.client.session.create({ id: SESSION, model: MODEL as never, agent: 'build' as never }));
    }
    const id = `msg_${ctx.request.id}`;
    const asked = await host.call(host.client.session.message.get({ sessionID: SESSION, messageID: id as never })).then(
      () => true,
      () => false,
    );
    if (!asked) {
      await host.call(
        host.client.session.prompt({
          sessionID: SESSION,
          id: id as never,
          text: message,
          delivery: 'queue',
          resume: true,
        }),
      );
    }
    // OpenCode has no hook at a model request's end: `stoppedBy` keeps the whole turn alive, its tools' calls included.
    return await stoppedBy(ctx, host, SESSION, () => answered(host, id));
  } finally {
    await host.close();
  }
}

/** OpenCode's session, read through OpenCode in a handler: its messages, each as `type: text`. */
async function history(ctx: restate.SessionContext) {
  // `restart: 'none'`: a read resumes no turn, which would ask the model.
  const host = await openOpenCode(database(ctx.db, 'opencode'), { restart: 'none' });
  try {
    // A key never written has no session: listing its messages throws.
    const exists = await host.call(host.client.session.get({ sessionID: SESSION })).then(
      () => true,
      () => false,
    );
    if (!exists) return [];
    return (await messagesOf(host)).flatMap((m) =>
      m.type === 'user' || m.type === 'assistant' ? [`${m.type}: ${m.type === 'user' ? m.text : textOf(m)}`] : [],
    );
  } finally {
    await host.close();
  }
}

/** `withOpenCode` as the example configures it, with the scripted model. */
const opencodeOf = (more: Parameters<typeof withOpenCode>[0] = {}) =>
  withOpenCode({
    plugins: [scriptedPlugin],
    config: { default_agent: 'build' },
    model: MODEL,
    agent: 'build',
    ...more,
  });

/** The example's `chat` through `opencode`'s closure: its tool pushed onto the plugins. */
const chatOn = (opencode: ReturnType<typeof opencodeOf>) => (ctx: restate.SessionContext, message: string) =>
  opencode(ctx, ({ ask, plugins }) => {
    plugins.push(toolsOf(ctx));
    return ask(message);
  });

/** The example's history through `opencode`'s closure: its messages, each as `type: text`. */
const historyOn = (opencode: ReturnType<typeof opencodeOf>) => (ctx: restate.SessionContext) =>
  opencode(ctx, async ({ messages }) =>
    (await messages()).flatMap((m) =>
      m.type === 'user' || m.type === 'assistant'
        ? [`${m.type}: ${m.type === 'user' ? m.text : textOf(m as Message)}`]
        : [],
    ),
  );

/**
 * A turn whose first attempt dies in its tool's call, finished by the next: what the model and the books saw. By
 * hand with the pieces, or through `withOpenCode`.
 */
async function diedInATool(how: 'pieces' | 'factory' = 'pieces') {
  const chat = how === 'pieces' ? turn : chatOn(opencodeOf());
  const { object, calls, keptInTool, inTool } = bankDyingIn(bank, [1]);
  const kept: number[] = [];
  script.reply = (request) => {
    kept.push(object.open());
    return teller(request);
  };
  const first = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'));
  await inTool(1);
  first.kill();
  const answer = await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result;
  return { object, calls, answer, kept, keptInTool, chat };
}

/** The last message's text of each request the model got. */
const asked = () => script.requests.map((r: Request) => r.prompt.at(-1)!).map((m) => JSON.stringify(m.content));

beforeEach(() => {
  script.requests.length = 0;
  script.reply = teller;
  script.lead = undefined;
});

describe('OpenCode on a plain session object, through its integration', () => {
  // Finding: OpenCode finishes a cut-off turn only by resuming it, which asks the model to continue. The model is
  // asked a third time, and makes the transfer again under a new call id: the idempotency key of the request and
  // the call id is not the first attempt's.
  it.fails('finishes a turn its attempt died in without asking the model again', async () => {
    const { calls, answer } = await diedInATool();
    expect(answer).toBe('Done: moved 5');
    expect(script.requests).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  }, 60_000);

  it.each(['pieces', 'factory'] as const)(
    '[T-32][T-2][U-7][U-9] finishes a turn its attempt died in by asking the model to continue, and continues it (%s)',
    async (how) => {
      const { object, calls, answer, kept, keptInTool, chat } = await diedInATool(how);
      expect(answer).toBe('Done: moved 5');
      // The whole turn runs kept alive (`stoppedBy` around the wait): each model request, and the tool's call too.
      expect(kept).toEqual([1, 1, 1]);
      expect(keptInTool).toEqual([1, 1]);
      // The prompt, OpenCode's request to continue (the cut-off call interrupted), and the new call's result.
      expect(script.requests).toHaveLength(3);
      expect(asked()[1]).toMatch(/The server restarted while you were working/);
      expect(calls).toHaveLength(2);
      // The call made again has a new id but the cut-off call's input, and so its key: Restate gives it the cut-off
      // call's invocation, and the transfer happens once (U-8; packages/e2e/turns.ts observes it on a Restate server).
      expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
      expect(calls[1]![1].idempotencyKey).toBe('inv1:{"from":1,"to":2,"amount":5}');

      // A retry after the answer answers from OpenCode's session, without the model.
      expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
      expect(script.requests).toHaveLength(3);

      expect(await object.run('inv2', (ctx) => chat(ctx, 'Hello')).result).toBe(
        'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
      );
      // OpenCode's own history went with the second message: the first turn is in its request.
      expect(script.requests.at(-1)!.prompt.length).toBeGreaterThan(2);
      // A handler reads it back through OpenCode.
      const read = await object.run('read', how === 'pieces' ? history : historyOn(opencodeOf())).result;
      expect(read.filter((m) => m.startsWith('user: '))).toEqual(['user: Please move 5 from 1 to 2', 'user: Hello']);
      expect(read.at(-1)).toBe('assistant: Ask me to "move 5 from 1 to 2", or to "audit" the books.');
    },
    60_000,
  );

  it('[U-9] the examples’ key is the same for the cut-off call and the call the model makes again, with its fields in another order and one the tool does not take', async () => {
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    script.reply = ({ prompt }) => {
      const last = prompt.at(-1)!;
      if (last.role === 'tool' && !/interrupted/i.test(fakeTextOf(last))) return { text: `Done: ${fakeTextOf(last)}` };
      // Asked to continue: the same transfer, its fields in another order, with one more.
      if (CONTINUE.test(fakeTextOf(last))) {
        return { call: { id: 'call_again', name: 'transfer', input: { amount: 5, to: 2, from: 1, note: 'again' } } };
      }
      return { call: { id: 'call_first', name: 'transfer', input: { from: 1, to: 2, amount: 5 } } };
    };
    const opencode = opencodeOf({ plugins: (ctx) => [scriptedPlugin, examplesTools(ctx)] });
    const first = object.run('inv1', (ctx) => opencode(ctx, ({ ask }) => ask('Move 5 from 1 to 2')));
    await inTool(1);
    first.kill();
    expect(await object.run('inv1', (ctx) => opencode(ctx, ({ ask }) => ask('Move 5 from 1 to 2'))).result).toBe(
      'Done: moved 5',
    );
    expect(calls.map(([, call]) => call.idempotencyKey)).toEqual([
      'inv1:{"from":1,"to":2,"amount":5}',
      'inv1:{"from":1,"to":2,"amount":5}',
    ]);
  }, 20_000);

  // Finding: OpenCode's database is a database of the key's own (`database`), which only a handler's `ctx.db`
  // opens: a view's database is a reader without the attempt behind it. And OpenCode's boot migrates its schema,
  // which writes.
  it('[T-7] cannot open OpenCode in a view', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    await object.run('inv1', (ctx) => turn(ctx, 'Hello')).result;
    await expect(
      object.read(async (ctx) => database(ctx.db as restate.Database, 'opencode').query('SELECT 1')),
    ).rejects.toThrow("database takes a handler's ctx.db");
  }, 60_000);

  it('reads an empty history in a handler on a key never written', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    expect(await object.run('read', (ctx) => history(ctx)).result).toEqual([]);
  }, 60_000);

  // The answer of a turn, as `ask` finds it: never another turn's.
  describe('answerOf', () => {
    const earlier = [{ id: 'msg_1', type: 'user', text: 'Hello' }, reply('a1', 'Hi'), idleMarker('i1')];

    it("[T-30] answers with the last reply of the message's turn", async () => {
      const host = holding([...earlier, { id: 'msg_2', type: 'user' }, reply('a2', 'Done'), idleMarker('i2')]);
      expect(await answerOf(host, SESSION, 'msg_2')).toBe('Done');
    });

    it('[T-30] fails, and not as terminal, for a message not in the session', async () => {
      const failed = answerOf(holding(earlier), SESSION, 'msg_2');
      await expect(failed).rejects.toThrow('msg_2');
      await expect(failed).rejects.not.toBeInstanceOf(restate.TerminalError);
      await expect(failed).rejects.not.toBeInstanceOf(TypeError);
    });

    it('[T-30] answers nothing for a turn that went idle without a reply', async () => {
      const host = holding([...earlier, { id: 'msg_2', type: 'user' }, idleMarker('i2')]);
      expect(await answerOf(host, SESSION, 'msg_2')).toBe('');
    });
  });
});

/** A fence that counts the statements OpenCode runs: none, if nothing was booted. */
function counting() {
  const fence = {
    statements: 0,
    get closed() {
      fence.statements++;
      return false;
    },
  };
  return fence;
}

/** `host`'s close replaced by one that closes the host, then fails: how often it was called. */
function failingClose(host: Host) {
  // Not a spy: the file's mock of `openOpenCode` already spies on `close`.
  const real = host.close.bind(host);
  let calls = 0;
  host.close = async () => {
    calls++;
    await real();
    throw new Error('the close failed');
  };
  return () => calls;
}

/** A turn cancelled in its tool's call, which never returns: OpenCode's interrupt ends it. */
async function cancelledInATool() {
  const { object, inTool } = bankDyingIn(bank, [1]);
  const opencode = opencodeOf();
  const first = object.run('inv1', (ctx) => chatOn(opencode)(ctx, 'Please move 5 from 1 to 2'));
  await inTool(1);
  first.cancel();
  await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
  return { object, opencode };
}

describe('withOpenCode', () => {
  it("[T-5][T-27][T-9] closes the host when the work returns, and boots on the key's database `opencode`", async () => {
    const object = objectOf(bank, async () => undefined);
    let close: MockInstance | undefined;
    const created = object.run('inv1', (ctx) =>
      opencodeOf()(ctx, async ({ host }) => {
        const booted = await host();
        close = vi.spyOn(booted, 'close');
        await booted.call(
          booted.client.session.create({ id: SESSION, model: MODEL as never, agent: 'build' as never }),
        );
        return 'created';
      }),
    );
    expect(await created.result).toBe('created');
    expect(close).toHaveBeenCalledOnce();
    // The session is in that database, as OpenCode opened on it directly finds it.
    const found = object.run('read', async (ctx) => {
      const host = await openOpenCode(database(ctx.db, 'opencode'), { restart: 'none' });
      try {
        return await host.call(host.client.session.get({ sessionID: SESSION })).then(() => true);
      } finally {
        await host.close();
      }
    });
    expect(await found.result).toBe(true);
  }, 60_000);

  it('[T-5] closes the host when the work throws', async () => {
    const object = objectOf(bank, async () => undefined);
    let close: MockInstance | undefined;
    const run = object.run('inv1', (ctx) =>
      opencodeOf()(ctx, async ({ host }) => {
        close = vi.spyOn(await host(), 'close');
        throw new Error('the work failed');
      }),
    );
    await expect(run.result).rejects.toThrow('the work failed');
    expect(close).toHaveBeenCalledOnce();
  }, 60_000);

  it("[T-5] keeps the work's error when closing the host fails too", async () => {
    const object = objectOf(bank, async () => undefined);
    let closes: (() => number) | undefined;
    const run = object.run('inv1', (ctx) =>
      opencodeOf()(ctx, async ({ host }) => {
        closes = failingClose(await host());
        throw new restate.TerminalError('the work failed');
      }),
    );
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow('the work failed');
    expect(closes!()).toBe(1);
  }, 60_000);

  it('[T-5] fails the invocation when closing the host fails after the work succeeded', async () => {
    const object = objectOf(bank, async () => undefined);
    const run = object.run('inv1', (ctx) =>
      opencodeOf()(ctx, async ({ host }) => {
        failingClose(await host());
        return 'done';
      }),
    );
    await expect(run.result).rejects.toThrow('the close failed');
  }, 60_000);

  it('[T-1] hands each invocation its own plugins: a tool pushed in one is not in the next', async () => {
    script.reply = (request) => {
      // A model that calls `transfer` for any prompt, and reports its result.
      if (request.prompt.at(-1)!.role === 'tool') return teller(request);
      return { call: { id: `call_${script.requests.length}`, name: 'transfer', input: { from: 1, to: 2, amount: 5 } } };
    };
    const { object, calls } = bankDyingIn(bank, []);
    const opencode = opencodeOf();
    const given: Plugin.Plugin[][] = [];
    const chat = (ctx: restate.SessionContext, push: boolean) =>
      opencode(ctx, ({ ask, plugins }) => {
        given.push([...plugins]);
        if (push) plugins.push(toolsOf(ctx));
        return ask('Please move 5 from 1 to 2');
      });
    expect(await object.run('inv1', (ctx) => chat(ctx, true)).result).toBe('Done: moved 5');
    // The model calls `transfer` again, which this invocation does not have: OpenCode answers it as an error.
    const second = await object.run('inv2', (ctx) => chat(ctx, false)).result;
    expect(second).toMatch(/^Done: /);
    expect(second).not.toBe('Done: moved 5');
    expect(calls).toHaveLength(1);
    expect(given).toEqual([[scriptedPlugin], [scriptedPlugin]]);
  }, 60_000);

  it('answers a tool turn, its tool given by the `plugins` option as a function', async () => {
    const { object, calls } = bankDyingIn(bank, []);
    const opencode = opencodeOf({ plugins: (ctx) => [scriptedPlugin, toolsOf(ctx)] });
    const answer = await object.run('inv1', (ctx) => opencode(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')))
      .result;
    expect(answer).toBe('Done: moved 5');
    expect(calls).toHaveLength(1);
  }, 60_000);

  it("[T-1] calls the `plugins` option once per invocation, with its ctx: each turn's tool is bound to its own", async () => {
    const { object, calls } = bankDyingIn(bank, []);
    const option = vi.fn<(ctx: restate.SessionContext) => Plugin.Plugin[]>((ctx) => [scriptedPlugin, toolsOf(ctx)]);
    const opencode = opencodeOf({ plugins: option });
    const seen: restate.SessionContext[] = [];
    const given: Plugin.Plugin[][] = [];
    const chat = (ctx: restate.SessionContext) =>
      opencode(ctx, ({ ask, plugins }) => {
        seen.push(ctx);
        given.push(plugins);
        return ask('Please move 5 from 1 to 2');
      });
    expect(await object.run('inv1', chat).result).toBe('Done: moved 5');
    expect(await object.run('inv2', chat).result).toBe('Done: moved 5');
    expect(option).toHaveBeenCalledTimes(2);
    expect(option.mock.calls[0]![0]).toBe(seen[0]);
    expect(option.mock.calls[1]![0]).toBe(seen[1]);
    // The closure's plugins are the option's, in an array of the invocation's own.
    expect(given[0]).toEqual(option.mock.results[0]!.value);
    expect(given[1]).not.toBe(given[0]);
    expect(calls.map(([, call]) => call.idempotencyKey)).toEqual([
      expect.stringMatching(/^inv1:/),
      expect.stringMatching(/^inv2:/),
    ]);
  }, 60_000);

  it('[T-1] takes plugins from the `plugins` option and the closure together', async () => {
    const { object, calls } = bankDyingIn(bank, []);
    const audits: string[] = [];
    const opencode = opencodeOf({ plugins: (ctx) => [scriptedPlugin, toolsOf(ctx)] });
    const chat = (ctx: restate.SessionContext, message: string) =>
      opencode(ctx, ({ ask, plugins }) => {
        plugins.push(auditOf(ctx, audits));
        return ask(message);
      });
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(await object.run('inv2', (ctx) => chat(ctx, 'Please audit the books')).result).toBe('Done: audited');
    expect(calls).toHaveLength(1);
    expect(audits).toEqual(['inv2']);
  }, 60_000);

  it('[T-3] asks again in one invocation under another request id; the same id again returns its turn, asking nothing', async () => {
    const object = objectOf(bank, async () => undefined);
    script.reply = leftModel();
    const answers = await object.run('inv1', (ctx) =>
      opencodeOf()(ctx, async ({ ask }) => [
        await ask('Hello'),
        await ask('Hello again', { requestId: 'second' }),
        await ask('Not asked', { requestId: 'second' }),
        await ask('Not asked either'),
      ]),
    ).result;
    expect(answers).toEqual(['Re: Hello', 'Re: Hello again', 'Re: Hello again', 'Re: Hello']);
    expect(script.requests).toHaveLength(2);
    // A retry of the invocation finds both turns, and asks nothing.
    const retried = await object.run('inv1', (ctx) =>
      opencodeOf()(ctx, async ({ ask }) => [await ask('Hello'), await ask('Hello again', { requestId: 'second' })]),
    ).result;
    expect(retried).toEqual(['Re: Hello', 'Re: Hello again']);
    expect(script.requests).toHaveLength(2);
  }, 60_000);

  it("[T-6][T-35] reads the session's messages, asks and calls nothing and resumes no turn, a turn another invocation left included", async () => {
    const { object, calls, inTool } = bankDyingIn(bank, [2]);
    const opencode = opencodeOf();
    await object.run('inv1', (ctx) => chatOn(opencode)(ctx, 'Hello')).result;
    // inv2 dies in its tool's call and is never retried: its turn is left claimed.
    const left = object.run('inv2', (ctx) => chatOn(opencode)(ctx, 'Please move 5 from 1 to 2'));
    await inTool(2);
    left.kill();
    expect(script.requests).toHaveLength(2);
    const read = await object.run('read', historyOn(opencode)).result;
    expect(read.filter((m) => m.startsWith('user: '))).toEqual(['user: Hello', 'user: Please move 5 from 1 to 2']);
    // Every boot, a reader's included, writes a lease row of OpenCode's own in its table `kv` and deletes it as the host
    // closes: two commits a read, which change no message.
    let writes = 0;
    expect(await object.run('read again', historyOn(opencode), { onSync: async () => void writes++ }).result).toEqual(
      read,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(writes).toBeGreaterThan(0);
    expect(script.requests).toHaveLength(2);
    expect(calls).toHaveLength(1);
  }, 60_000);

  it('[T-6] reads no messages on a key never written', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    expect(await object.run('read', historyOn(opencodeOf())).result).toEqual([]);
  }, 60_000);

  it('[T-27][T-6] boots nothing until used, and reads before and after an ask', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const fence = counting();
    const opencode = opencodeOf({ fence });
    await object.run('inv0', (ctx) => opencode(ctx, async () => 'nothing')).result;
    expect(fence.statements).toBe(0);
    const said = await object.run('inv1', (ctx) =>
      opencode(ctx, async ({ ask, messages }) => {
        const before = await messages();
        await ask('Hello');
        return { before, after: (await messages()).filter((m) => m.type === 'user' || m.type === 'assistant') };
      }),
    ).result;
    expect(said.before).toEqual([]);
    expect(said.after.map((m) => m.type)).toEqual(['user', 'assistant']);
    expect(fence.statements).toBeGreaterThan(0);
  }, 60_000);

  it('[T-4] refuses to be used after its closure ended, with a plain Error; its plugins stay writable, to no effect', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const fence = counting();
    const opencode = opencodeOf({ fence });
    let leaked: OpenCode | undefined;
    await object.run('inv1', (ctx) => opencode(ctx, async (given) => void (leaked = given))).result;
    for (const use of [leaked!.ask('Hello'), leaked!.messages(), leaked!.host()]) {
      await expect(use).rejects.toThrow(/this invocation has ended/);
      await expect(use).rejects.not.toBeInstanceOf(restate.TerminalError);
    }
    leaked!.plugins.push(scriptedPlugin);
    expect(leaked!.plugins).toEqual([scriptedPlugin, scriptedPlugin]);
    expect(fence.statements).toBe(0);
  }, 60_000);

  it('[T-2][T-29][T-32] submits no second prompt on a retry of a request whose prompt is in the session, and answers its turn', async () => {
    const { object, inTool } = bankDyingIn(bank, [1]);
    const opencode = opencodeOf();
    // The first attempt submits the prompt, and is cut off in the turn's tool call.
    const first = object.run('inv1', (ctx) => chatOn(opencode)(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    let prompts: MockInstance | undefined;
    const retry = object.run('inv1', (ctx) =>
      opencode(ctx, async ({ ask, host, plugins }) => {
        plugins.push(toolsOf(ctx));
        prompts = vi.spyOn((await host()).client.session, 'prompt');
        return ask('Please move 5 from 1 to 2');
      }),
    );
    expect(await retry.result).toBe('Done: moved 5');
    expect(prompts).not.toHaveBeenCalled();
    const read = await object.run('read', historyOn(opencode)).result;
    expect(read.filter((m) => m.startsWith('user: '))).toEqual(['user: Please move 5 from 1 to 2']);
  }, 60_000);

  it("[T-29] prompts only once the boot's sweep is done", async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const held = Promise.withResolvers<void>();
    let early: number | undefined;
    const answer = await object.run('inv1', (ctx) =>
      opencodeOf()(ctx, async ({ ask, host }) => {
        const h = await host();
        // The sweep is held open until the test releases it.
        const swept = h.swept;
        h.swept = swept.then(() => held.promise);
        const prompts = vi.spyOn(h.client.session, 'prompt');
        const pending = ask('Hello');
        // Long enough for a prompt that does not wait for the sweep: a few in-process calls.
        await new Promise((resolve) => setTimeout(resolve, 300));
        early = prompts.mock.calls.length;
        held.resolve();
        const said = await pending;
        expect(prompts).toHaveBeenCalledOnce();
        return said;
      }),
    ).result;
    expect(early).toBe(0);
    expect(answer).toBe('Ask me to "move 5 from 1 to 2", or to "audit" the books.');
  }, 60_000);

  it('[T-35] closes the host messages() boots to read before it returns, also when the read throws', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const opencode = opencodeOf();
    await object.run('inv1', (ctx) => chatOn(opencode)(ctx, 'Hello')).result;
    hosts.all.length = 0;
    const seen = await object.run('read', (ctx) =>
      opencode(ctx, async ({ messages }) => {
        const said = await messages();
        const closed = hosts.all.map((h) => h.close.mock.calls.length);
        hosts.failCall = 2;
        try {
          const failed = await messages().catch((error: unknown) => error);
          return { said, closed, failed, closedAfter: hosts.all.map((h) => h.close.mock.calls.length) };
        } finally {
          hosts.failCall = undefined;
        }
      }),
    ).result;
    expect(seen.said.filter((m) => m.type === 'user')).toHaveLength(1);
    expect(hosts.all.map((h) => h.restart)).toEqual(['none', 'none']);
    expect(seen.closed).toEqual([1]);
    expect(seen.failed).toEqual(new Error('the read failed'));
    expect(seen.closedAfter).toEqual([1, 1]);
  }, 60_000);

  describe('a read that fails is not a session or message missing', () => {
    const failure = new Error('the host closed');
    beforeEach(() => {
      hosts.failure = failure;
      return () => {
        hosts.failCall = undefined;
        hosts.failure = new Error('the read failed');
      };
    });

    it('[T-31] rejects out of messages() when reading the session fails', async () => {
      const object = objectOf(bank, async () => 'moved 5');
      const opencode = opencodeOf();
      await object.run('inv1', (ctx) => chatOn(opencode)(ctx, 'Hello')).result;
      // The reader's first call reads the session.
      hosts.failCall = 1;
      await expect(object.run('read', historyOn(opencode)).result).rejects.toBe(failure);
    }, 60_000);

    it('[T-31] rejects out of ask, creating no session, when reading the session fails', async () => {
      const object = objectOf(bank, async () => 'moved 5');
      const spies: MockInstance[] = [];
      hosts.failCall = 1;
      const run = object.run('inv1', (ctx) =>
        opencodeOf()(ctx, async ({ ask, host }) => {
          const { session } = (await host()).client;
          spies.push(vi.spyOn(session, 'create'), vi.spyOn(session, 'prompt'));
          return ask('Hello');
        }),
      );
      await expect(run.result).rejects.toBe(failure);
      expect(spies.map((s) => s.mock.calls.length)).toEqual([0, 0]);
      expect(script.requests).toHaveLength(0);
    }, 60_000);

    it('[T-31] rejects out of ask, prompting nothing, when reading the message fails', async () => {
      const object = objectOf(bank, async () => 'moved 5');
      const opencode = opencodeOf();
      await object.run('inv1', (ctx) => chatOn(opencode)(ctx, 'Hello')).result;
      const spies: MockInstance[] = [];
      // The session is read first, then the message.
      hosts.failCall = 2;
      const run = object.run('inv2', (ctx) =>
        opencode(ctx, async ({ ask, host }) => {
          const { session } = (await host()).client;
          spies.push(vi.spyOn(session, 'create'), vi.spyOn(session, 'prompt'));
          return ask('Hello again');
        }),
      );
      await expect(run.result).rejects.toBe(failure);
      expect(spies.map((s) => s.mock.calls.length)).toEqual([0, 0]);
      expect(script.requests).toHaveLength(1);
    }, 60_000);
  });

  it('[T-30][C-3] calls the host no more once a cancelled ask has rejected, its wait abandoned', async () => {
    const { object, inTool } = bankDyingIn(bank, [1]);
    const counts: { waits?: MockInstance; lists?: MockInstance } = {};
    const calls = () => counts.waits!.mock.calls.length + counts.lists!.mock.calls.length;
    let atRejection: number | undefined;
    const run = object.run('inv1', (ctx) =>
      opencodeOf()(ctx, async ({ ask, host, plugins }) => {
        plugins.push(toolsOf(ctx));
        const { client } = await host();
        // Once the turn's tool call hangs, the wait returns at once, so the answer is polled for; and the interrupt
        // fails, so the cancellation abandons the wait instead of ending the turn.
        counts.waits = vi.spyOn(client.session, 'wait').mockReturnValue(Effect.promise(() => inTool(1)));
        counts.lists = vi.spyOn(client.message, 'list');
        vi.spyOn(client.session, 'interrupt').mockReturnValue(Effect.fail(new Error('the interrupt failed')));
        return ask('Please move 5 from 1 to 2').catch((error: unknown) => {
          atRejection = calls();
          throw error;
        });
      }),
    );
    await inTool(1);
    // Polling.
    const polled = calls();
    while (calls() < polled + 4) await new Promise((resolve) => setTimeout(resolve, 5));
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(atRejection).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls()).toBe(atRejection);
  }, 60_000);

  it('[T-30][A-29][C-3] ends a turn that does not succeed with a TerminalError: a run again of a turn a cancellation interrupted', async () => {
    const { object, opencode } = await cancelledInATool();
    const again = object.run('inv1', (ctx) => chatOn(opencode)(ctx, 'Please move 5 from 1 to 2'));
    await expect(again.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(again.result).rejects.toThrow(/^unanswered: interrupted$/);
    expect(script.requests).toHaveLength(1);
  }, 60_000);

  it('[C-3][A-27] holds the partial reply of a cancelled turn, read through messages()', async () => {
    const { object, opencode } = await cancelledInATool();
    const read = await object.run('read', historyOn(opencode)).result;
    expect(read).toEqual(['user: Please move 5 from 1 to 2', 'assistant: On it.']);
  }, 60_000);

  it('[T-9] keeps the session the options name', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const other = opencodeOf({ session: 'ses_other' });
    await object.run('inv1', (ctx) => chatOn(other)(ctx, 'Hello')).result;
    expect(await object.run('read', historyOn(opencodeOf())).result).toEqual([]);
    expect(await object.run('read2', historyOn(other)).result).toHaveLength(2);
  }, 60_000);
});

describe('stoppedBy', () => {
  it('[C-3] ends its wait at the attempt’s end after a cancellation, whose interrupt has not ended it', async () => {
    const run = objectOf(bank, async () => undefined).run('inv1', async (ctx) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      // An interrupt that never settles, and a turn that never ends: only the attempt's end ends the wait.
      const host = {
        call: () => new Promise(() => {}),
        client: { session: { interrupt: () => ({}) } },
      } as unknown as Host;
      const waiting = stoppedBy(ctx, host, 'ses_x', () => new Promise<never>(() => {}));
      run.cancel();
      await new Promise((resolve) => setTimeout(resolve, 10));
      run.kill();
      // What the wait ended with (the handler's own end, failing after the cancellation reached it, is that).
      return waiting.catch((error: unknown) => error);
    });
    expect(await run.result).toBeInstanceOf(AttemptShutDown);
  });
});

/** What OpenCode decided about each failed model request: its attempt, and its decision before the hook's change. */
interface Decided {
  attempt: number;
  decision: { retry: boolean; delay?: number };
  error: unknown;
}

/**
 * A plugin whose `session` `retry` hook (OpenCode's own seam for its model retry policy) records each decision of
 * OpenCode's, and then `change`s it: by default, a retry OpenCode decided is made at once.
 */
const retriesOf = (
  decided: Decided[],
  change: (decision: Decided['decision']) => Decided['decision'] = (d) => (d.retry ? { retry: true, delay: 0 } : d),
): Plugin.Plugin => ({
  id: 'test.retries',
  async setup(ctx) {
    const hook = await ctx.session.hook(
      'retry',
      (event) => {
        decided.push({ attempt: event.attempt, decision: { ...event.decision }, error: event.error });
        event.decision = change(event.decision) as typeof event.decision;
      },
      { providerID: MODEL.providerID },
    );
    return () => hook.dispose();
  },
});

describe('a model request that fails', () => {
  it('[T-33][A-29][T-41] is retried by OpenCode ten times, 2 s then up to 10 s apart, and the turn then ends failed: a TerminalError; each request a span that ends with the failure', async () => {
    const object = objectOf(bank, async () => undefined);
    const decided: Decided[] = [];
    script.reply = () => {
      throw new Error('the provider failed');
    };
    const opencode = opencodeOf({ plugins: [scriptedPlugin, retriesOf(decided)] });
    const spans: Span[] = [];
    const run = object.run('inv1', (ctx) => opencode(ctx, ({ ask }) => ask('Hello')), { spans });
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow(/^unanswered: failed$/);
    // The first request and ten retries; after the tenth, OpenCode's policy gives up without asking the hook.
    expect(script.requests).toHaveLength(11);
    // A span per request, each ended with the provider's failure, none left open.
    expect(spans.map((s) => s.name)).toEqual(Array.from({ length: 11 }, () => 'model scripted/scripted'));
    expect(spans.every((s) => endOf(s) !== undefined && s.failure?.includes('the provider failed'))).toBe(true);
    expect(decided.map((d) => d.attempt)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(decided.every((d) => d.decision.retry)).toBe(true);
    // OpenCode's own delays: exponential from 2 s, at most 10 s, jittered by ±20%.
    const delays = decided.map((d) => d.decision.delay!);
    const proposed = [2, 4, 8, 10, 10, 10, 10, 10, 10, 10].map((s) => s * 1000);
    delays.forEach((delay, i) => {
      expect(delay).toBeGreaterThanOrEqual(proposed[i]! * 0.8);
      expect(delay).toBeLessThanOrEqual(Math.ceil(proposed[i]! * 1.2));
    });
    // A retry of the invocation asks the model nothing: the turn has ended.
    const again = object.run('inv1', (ctx) => opencode(ctx, ({ ask }) => ask('Hello')));
    await expect(again.result).rejects.toThrow(/^unanswered: failed$/);
    expect(script.requests).toHaveLength(11);
  }, 20_000);

  it('[T-33] is not retried when a plugin says so: one request, and the turn ends failed', async () => {
    const object = objectOf(bank, async () => undefined);
    const decided: Decided[] = [];
    script.reply = () => {
      throw new Error('the provider failed');
    };
    const opencode = opencodeOf({ plugins: [scriptedPlugin, retriesOf(decided, () => ({ retry: false }))] });
    const run = object.run('inv1', (ctx) => opencode(ctx, ({ ask }) => ask('Hello')));
    await expect(run.result).rejects.toThrow(/^unanswered: failed$/);
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    expect(script.requests).toHaveLength(1);
    expect(decided).toHaveLength(1);
  }, 20_000);

  it('[T-33] is not retried when the provider rejects the request (HTTP 400): one request, and the turn ends failed', async () => {
    const object = objectOf(bank, async () => undefined);
    const decided: Decided[] = [];
    script.reply = () => {
      throw new APICallError({
        message: 'bad request',
        url: 'https://scripted.invalid/v1',
        requestBodyValues: {},
        statusCode: 400,
        isRetryable: false,
      });
    };
    const opencode = opencodeOf({ plugins: [scriptedPlugin, retriesOf(decided)] });
    const run = object.run('inv1', (ctx) => opencode(ctx, ({ ask }) => ask('Hello')));
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow(/^unanswered: failed$/);
    expect(script.requests).toHaveLength(1);
    // OpenCode asks the hook, deciding no retry.
    expect(decided.map((d) => d.decision)).toEqual([{ retry: false }]);
  }, 20_000);
});

/** The texts of the user messages of `request`, as the model gets them (OpenCode's synthetic ones included). */
const usersOf = (request: Request) => request.prompt.filter((m) => m.role === 'user').map((m) => fakeTextOf(m));

/**
 * A model for a turn left in its tool call: `teller` for the transfer, `Resumed` when the last message asks it to
 * continue (once `resumed` settles, after `onAsked` is called), and `Re: <text>` for any other message.
 */
const leftModel =
  (resumed: Promise<void> = Promise.resolve(), onAsked = () => {}) =>
  async (request: Request) => {
    const last = fakeTextOf(request.prompt.at(-1)!);
    if (CONTINUE.test(last)) {
      onAsked();
      await resumed;
      return { text: 'Resumed' };
    }
    if (/move \d+/.test(last) || request.prompt.at(-1)!.role === 'tool') return teller(request);
    return { text: `Re: ${last}` };
  };

/** `host`'s prompts, each made once `before` settles, which settle `submitted` once the first is stored. */
function holdingPrompts(host: Host, before: Promise<void>, submitted: PromiseWithResolvers<void>) {
  const { session } = host.client;
  const prompt = session.prompt.bind(session);
  session.prompt = (input: unknown) =>
    Effect.promise(() => before).pipe(
      Effect.andThen(prompt(input) as Effect.Effect<unknown>),
      Effect.tap(() => Effect.sync(() => submitted.resolve())),
    );
}

/** A turn of inv1 that dies in its tool's call, and is never retried: left claimed. */
async function leftInATool() {
  const { object, inTool } = bankDyingIn(bank, [1]);
  const opencode = opencodeOf();
  const left = object.run('inv1', (ctx) => chatOn(opencode)(ctx, 'Please move 5 from 1 to 2'));
  await inTool(1);
  left.kill();
  return { object, opencode };
}

describe('a turn another invocation left', () => {
  it("[T-34][T-35] is resumed by the next invocation's boot, a read before it leaving it claimed, and the next message joins it", async () => {
    script.reply = leftModel();
    const { object, opencode } = await leftInATool();
    // A read resumes nothing.
    await object.run('read', historyOn(opencode)).result;
    expect(script.requests).toHaveLength(1);
    expect(await object.run('inv2', (ctx) => chatOn(opencode)(ctx, 'Hello')).result).toBe('Re: Hello');
    // The request answered holds the left message, OpenCode's request to continue it, and the new message.
    expect(usersOf(script.requests.at(-1)!)).toEqual([
      'Please move 5 from 1 to 2',
      expect.stringMatching(CONTINUE),
      'Hello',
    ]);
    // Resumed, not ended: the session's one idle marker is the last turn's.
    const read = await object.run('read2', (ctx) => opencode(ctx, ({ messages }) => messages())).result;
    expect(read.filter((m) => m.type === 'idle').map((m) => m.outcome)).toEqual(['succeeded']);
    expect(read.at(-1)!.type).toBe('idle');
  }, 20_000);

  it("[A-30][T-34] the next message, submitted while the resumed turn's step runs, starts after that turn's last step, in the same drain", async () => {
    const continued = Promise.withResolvers<void>();
    const submitted = Promise.withResolvers<void>();
    // Asked to continue, the model audits (once the next message is stored), then answers the audit's result.
    const left = leftModel();
    script.reply = async (request) => {
      const last = request.prompt.at(-1)!;
      if (CONTINUE.test(fakeTextOf(last))) {
        continued.resolve();
        await submitted.promise;
        return { call: { id: 'call_audit', name: 'audit', input: {} } };
      }
      if (last.role === 'tool' && fakeTextOf(last) === 'audited') return { text: 'Audited' };
      return left(request);
    };
    const audits: string[] = [];
    const { object, opencode } = await leftInATool();
    const next = object.run('inv2', (ctx) =>
      opencode(ctx, async ({ ask, host, plugins }) => {
        plugins.push(toolsOf(ctx), auditOf(ctx, audits));
        holdingPrompts(await host(), continued.promise, submitted);
        return ask('Hello');
      }),
    );
    expect(await next.result).toBe('Re: Hello');
    expect(audits).toEqual(['inv2']);
    // The resumed turn's steps (asked to continue, then the audit's result) without the new message; then the new one.
    expect(script.requests.slice(1).map(usersOf)).toEqual([
      ['Please move 5 from 1 to 2', expect.stringMatching(CONTINUE)],
      ['Please move 5 from 1 to 2', expect.stringMatching(CONTINUE)],
      ['Please move 5 from 1 to 2', expect.stringMatching(CONTINUE), 'Hello'],
    ]);
    // No idle marker between the resumed turn's last reply and the new message.
    const read = await object.run('read', (ctx) => opencode(ctx, ({ messages }) => messages())).result;
    expect(read.map((m) => (m.type === 'assistant' ? `assistant: ${textOf(m as Message)}` : m.type))).toEqual([
      'user',
      'assistant: On it.',
      'synthetic',
      'assistant: ',
      'assistant: Audited',
      'user',
      'assistant: Re: Hello',
      'idle',
    ]);
  }, 20_000);

  it('[C-8][T-34][A-38] a retry that starts with a cancellation owed fails in the boot, asks nothing, and leaves the turn claimed', async () => {
    script.reply = leftModel();
    const { object, opencode } = await leftInATool();
    hosts.all.length = 0;
    const retry = object.run('inv1', (ctx) => chatOn(opencode)(ctx, 'Please move 5 from 1 to 2'), { cancelled: true });
    await expect(retry.result).rejects.toBeInstanceOf(restate.CancelledError);
    // The boot failed: no host was booted, and the model was not asked.
    expect(hosts.all).toEqual([]);
    expect(script.requests).toHaveLength(1);
    // The turn is still claimed: the next invocation's boot resumes it.
    expect(await object.run('inv2', (ctx) => chatOn(opencode)(ctx, 'Hello')).result).toBe('Re: Hello');
    expect(usersOf(script.requests.at(-1)!)).toEqual([
      'Please move 5 from 1 to 2',
      expect.stringMatching(CONTINUE),
      'Hello',
    ]);
  }, 20_000);

  it("[C-10][A-27] after a cancellation, the next message's first request holds the cancelled message before it", async () => {
    const { object, opencode } = await cancelledInATool();
    script.reply = leftModel();
    expect(await object.run('inv2', (ctx) => chatOn(opencode)(ctx, 'Hello')).result).toBe('Re: Hello');
    expect(script.requests).toHaveLength(2);
    expect(usersOf(script.requests[1]!)).toEqual(['Please move 5 from 1 to 2', 'Hello']);
  }, 20_000);
});

describe('a cancellation while no scope of the turn is open', () => {
  // Observed: the cancellation arrives while the boot's migrations run in one transaction, which it does not fail
  // (S-20). It goes to the next statement, one of OpenCode's background work (a query of its `project` table), which
  // OpenCode ignores: the boot completes. `stoppedBy`'s scope then opens with its signal aborted, and the interrupt
  // drops the prompt (see "a cancellation after the prompt was submitted"). Had it gone to a statement of the boot's
  // own, the boot would have failed (C-8). Either way: no model request, no message stored.
  it("[C-11] during the boot: the turn ends with the CancelledError, the model not asked and the message not among the session's messages", async () => {
    const object = objectOf(bank, async () => undefined);
    // Cancelled as OpenCode's boot makes its second statement.
    let statements = 0;
    const fence = {
      get closed() {
        if (++statements === 2) run.cancel();
        return false;
      },
    };
    const opencode = opencodeOf({ fence });
    const run = object.run('inv1', (ctx) => opencode(ctx, ({ ask }) => ask('Hello')));
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(script.requests).toHaveLength(0);
    const read = await object.run('read', (ctx) => opencode(ctx, ({ messages }) => messages())).result;
    expect(read.filter((m) => m.type === 'user')).toEqual([]);
  }, 20_000);

  it('[C-11] after the boot, before the prompt: the next statement rejects, and the turn ends with the CancelledError', async () => {
    const object = objectOf(bank, async () => undefined);
    const spies: MockInstance[] = [];
    const run = object.run('inv1', (ctx) =>
      opencodeOf()(ctx, async ({ ask, host }) => {
        const { session } = (await host()).client;
        spies.push(vi.spyOn(session, 'create'), vi.spyOn(session, 'prompt'));
        run.cancel();
        return ask('Hello');
      }),
    );
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    // The next statement is OpenCode's, or the turn's: OpenCode's boot leaves background statements running (its
    // lease in `kv`, its automations), which may take the cancellation and ignore it; `ask`'s own then go through,
    // and the scope `stoppedBy` opens ends the turn.
    expect(spies.map((s) => s.mock.calls.length).every((n) => n <= 1)).toBe(true);
    expect(script.requests).toHaveLength(0);
  }, 20_000);
});

describe('the prompt', () => {
  it("[A-43][T-29][T-32] is stored before the turn's first model request: a crash there, and the retry finds it and prompts nothing", async () => {
    const object = objectOf(bank, async () => undefined);
    const opencode = opencodeOf();
    // The attempt dies as the model is first asked; the request never answers.
    script.reply = () => {
      first.kill();
      return new Promise<never>(() => {});
    };
    const first = object.run('inv1', (ctx) => opencode(ctx, ({ ask }) => ask('Hello')));
    await expect(first.result).rejects.toBeInstanceOf(AttemptShutDown);
    expect(script.requests).toHaveLength(1);
    script.reply = leftModel();
    let prompts: MockInstance | undefined;
    const retry = object.run('inv1', (ctx) =>
      opencode(ctx, async ({ ask, host }) => {
        prompts = vi.spyOn((await host()).client.session, 'prompt');
        return ask('Hello');
      }),
    );
    // The boot resumed the turn, whose request holds the message once.
    expect(await retry.result).toBe('Resumed');
    expect(prompts).not.toHaveBeenCalled();
    expect(usersOf(script.requests.at(-1)!)).toEqual(['Hello', expect.stringMatching(CONTINUE)]);
  }, 20_000);

  // Observed: a prompt queued (`delivery: 'queue'`) is not a message of the session when `prompt` returns; OpenCode
  // stores it as its turn takes it up. A retry that comes in between does not find it, and prompts again.
  it('[T-29][A-43] is not in the session yet when the submit returns: a crash there, the retry prompts again, and the session holds it once', async () => {
    const object = objectOf(bank, async () => undefined);
    const opencode = opencodeOf();
    script.reply = leftModel();
    let found: boolean | undefined;
    const first = object.run('inv1', (ctx) =>
      opencode(ctx, async ({ ask, host }) => {
        const h = await host();
        const { session } = h.client;
        const prompt = session.prompt.bind(session);
        session.prompt = (input: unknown) =>
          (prompt(input) as Effect.Effect<unknown>).pipe(
            Effect.tap(() =>
              Effect.promise(async () => {
                found = await h.call(session.message.get({ sessionID: SESSION, messageID: 'msg_inv1' as never })).then(
                  () => true,
                  () => false,
                );
                first.kill();
              }),
            ),
          );
        return ask('Hello');
      }),
    );
    await expect(first.result).rejects.toBeInstanceOf(AttemptShutDown);
    expect(found).toBe(false);
    expect(script.requests).toHaveLength(0);
    let prompts: MockInstance | undefined;
    const retry = object.run('inv1', (ctx) =>
      opencode(ctx, async ({ ask, host }) => {
        prompts = vi.spyOn((await host()).client.session, 'prompt');
        return ask('Hello');
      }),
    );
    expect(await retry.result).toBe('Re: Hello');
    expect(prompts).toHaveBeenCalledOnce();
    expect(script.requests.map(usersOf)).toEqual([['Hello']]);
  }, 20_000);
});

describe('a cancellation after the prompt was submitted, before OpenCode took it up', () => {
  // Observed, against C-3, C-10 and A-27: the interrupt ends the turn before it took the queued prompt up. The
  // session holds only an idle marker `interrupted`, `answerOf` fails as for a message not in the session (a plain
  // Error), and the invocation ends with the CancelledError only because the cancellation was delivered (S-22). The
  // prompt stays queued: the next invocation's turn takes it up first, and the model is asked the cancelled message
  // on its own, then the next one behind it.
  it('[C-3][C-10][A-27] the interrupt leaves the message queued: the next invocation asks it first, then its own', async () => {
    const object = objectOf(bank, async () => undefined);
    const opencode = opencodeOf();
    script.reply = leftModel();
    let failed: unknown;
    const run = object.run('inv1', (ctx) =>
      opencode(ctx, async ({ ask, host }) => {
        const { session } = (await host()).client;
        const prompt = session.prompt.bind(session);
        session.prompt = (input: unknown) =>
          (prompt(input) as Effect.Effect<unknown>).pipe(Effect.tap(() => Effect.sync(() => run.cancel())));
        return ask('First').catch((error: unknown) => {
          failed = error;
          throw error;
        });
      }),
    );
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(failed).not.toBeInstanceOf(restate.TerminalError);
    expect(String(failed)).toMatch(/message msg_inv1 is not in the session/);
    expect(script.requests).toHaveLength(0);
    const read = await object.run('read', (ctx) => opencode(ctx, ({ messages }) => messages())).result;
    expect(read.map((m) => [m.type, m.outcome])).toEqual([['idle', 'interrupted']]);
    expect(await object.run('inv2', (ctx) => opencode(ctx, ({ ask }) => ask('Second'))).result).toBe('Re: Second');
    expect(script.requests.map(usersOf)).toEqual([['First'], ['First', 'Second']]);
  }, 20_000);
});

describe('withOpenCode, by rule', () => {
  it('[T-1] calls the `plugins` option once per invocation, before the closure runs, also when the closure only reads or does nothing', async () => {
    const object = objectOf(bank, async () => undefined);
    const order: string[] = [];
    const opencode = opencodeOf({
      plugins: () => {
        order.push('plugins');
        return [scriptedPlugin];
      },
    });
    await object.run('inv1', (ctx) =>
      opencode(ctx, async () => {
        order.push('nothing');
      }),
    ).result;
    await object.run('read', (ctx) =>
      opencode(ctx, async ({ messages }) => {
        order.push('reads');
        return messages();
      }),
    ).result;
    expect(order).toEqual(['plugins', 'nothing', 'plugins', 'reads']);
  }, 20_000);

  it('[T-3] after an ask that failed before it prompted, an ask under the same id prompts and answers', async () => {
    const object = objectOf(bank, async () => undefined);
    const prompts: MockInstance[] = [];
    script.reply = leftModel();
    // The first ask's first call of the host (reading the session) fails.
    hosts.failCall = 1;
    try {
      const answer = await object.run('inv1', (ctx) =>
        opencodeOf()(ctx, async ({ ask, host }) => {
          prompts.push(vi.spyOn((await host()).client.session, 'prompt'));
          await expect(ask('Hello')).rejects.toBe(hosts.failure);
          return ask('Hello');
        }),
      ).result;
      expect(answer).toBe('Re: Hello');
      expect(prompts[0]).toHaveBeenCalledTimes(1);
      expect(script.requests).toHaveLength(1);
    } finally {
      hosts.failCall = undefined;
    }
  }, 20_000);

  it("[T-6] on a key never written, messages() writes: the boot creates OpenCode's tables", async () => {
    const object = objectOf(bank, async () => undefined);
    const opencode = opencodeOf();
    await object.run('inv0', (ctx) => opencode(ctx, async () => 'nothing')).result;
    const untouched = new Map(object.map);
    expect(await object.run('read', (ctx) => opencode(ctx, ({ messages }) => messages())).result).toEqual([]);
    expect(object.map).not.toEqual(untouched);
    expect(script.requests).toHaveLength(0);
  }, 20_000);

  it('[T-6][T-35] messages() in a closure that booted for writing reads through that host, booting no other', async () => {
    const object = objectOf(bank, async () => undefined);
    const opencode = opencodeOf();
    await object.run('inv1', (ctx) => opencode(ctx, ({ ask }) => ask('Hello'))).result;
    hosts.all.length = 0;
    const read = await object.run('inv2', (ctx) =>
      opencode(ctx, async ({ host, messages }) => {
        await host();
        return messages();
      }),
    ).result;
    expect(read.filter((m) => m.type === 'user').map((m) => m.text)).toEqual(['Hello']);
    // One host: the writing one (OpenCode's default restart, `resume`), and no reader (`none`).
    expect(hosts.all.map((h) => h.restart)).toEqual([undefined]);
  }, 20_000);

  it('[T-7] in a view, fails at database() with a TerminalError', async () => {
    const object = objectOf(bank, async () => undefined);
    const read = object.read((ctx) =>
      opencodeOf()(ctx as unknown as restate.SessionContext, ({ messages }) => messages()),
    );
    await expect(read).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(read).rejects.toThrow("database takes a handler's ctx.db");
  }, 20_000);

  it('[T-8] a turn finds the earlier one as OpenCode stored it: its request holds the earlier message and reply', async () => {
    const object = objectOf(bank, async () => undefined);
    const opencode = opencodeOf();
    script.reply = leftModel();
    expect(await object.run('inv1', (ctx) => opencode(ctx, ({ ask }) => ask('Hello'))).result).toBe('Re: Hello');
    expect(await object.run('inv2', (ctx) => opencode(ctx, ({ ask }) => ask('Again'))).result).toBe('Re: Again');
    const { prompt } = script.requests[1]!;
    expect(prompt.filter((m) => m.role !== 'system').map((m) => `${m.role}: ${fakeTextOf(m)}`)).toEqual([
      'user: Hello',
      'assistant: Re: Hello',
      'user: Again',
    ]);
  }, 20_000);

  it("[T-9][A-29][T-30] keys each message by its request id as it is, and finds each turn's answer whatever ids sort before or after it", async () => {
    const object = objectOf(bank, async () => undefined);
    const opencode = opencodeOf();
    script.reply = leftModel();
    // Message ids that sort after OpenCode's own ids (`msg_2…`), before them, and of Restate's shape.
    const ids = ['zz:late', '00/early', 'inv_1fRa5xQe8T0bAcYz'];
    for (const id of ids) {
      expect(await object.run(id, (ctx) => opencode(ctx, ({ ask }) => ask(`Turn ${id}`))).result).toBe(
        `Re: Turn ${id}`,
      );
    }
    const read = await object.run('read', (ctx) => opencode(ctx, ({ messages }) => messages())).result;
    // In the order asked, each prompt before its reply and its turn's idle marker.
    expect(read.map((m) => (m.type === 'user' ? m.id : m.type))).toEqual([
      'msg_zz:late',
      'assistant',
      'idle',
      'msg_00/early',
      'assistant',
      'idle',
      'msg_inv_1fRa5xQe8T0bAcYz',
      'assistant',
      'idle',
    ]);
    // A retry of each finds its own turn's answer, on pages of two messages, without the model.
    for (const id of ids) {
      const again = object.run(id, (ctx) =>
        opencode(ctx, async ({ ask, host }) => {
          const { message } = (await host()).client;
          const list = message.list.bind(message);
          message.list = (input: { limit?: number }) =>
            list(input.limit === undefined ? input : { ...input, limit: 2 });
          return ask(`Turn ${id}`);
        }),
      );
      expect(await again.result).toBe(`Re: Turn ${id}`);
    }
    expect(script.requests).toHaveLength(3);
  }, 20_000);

  it('[T-27][A-32] boots once per closure, with the plugins as they are at the boot: a tool pushed after the boot is not offered', async () => {
    const object = objectOf(bank, async () => undefined);
    const audits: string[] = [];
    hosts.all.length = 0;
    await object.run('inv1', (ctx) =>
      opencodeOf()(ctx, async ({ ask, host, plugins }) => {
        const booted = await host();
        plugins.push(auditOf(ctx, audits));
        expect(await host()).toBe(booted);
        return ask('Please audit the books');
      }),
    ).result;
    expect(script.requests[0]!.tools).not.toContain('audit');
    expect(audits).toEqual([]);
    expect(hosts.all.map((h) => h.restart)).toEqual([undefined]);
  }, 20_000);

  it('[T-29] creates a missing session with the `model` and `agent` options, and prompts under the message id, queued and resuming', async () => {
    const object = objectOf(bank, async () => undefined);
    const opencode = opencodeOf();
    script.reply = leftModel();
    const spied: { create: MockInstance; prompt: MockInstance }[] = [];
    const chat = (ctx: restate.SessionContext, message: string) =>
      opencode(ctx, async ({ ask, host }) => {
        const { session } = (await host()).client;
        spied.push({ create: vi.spyOn(session, 'create'), prompt: vi.spyOn(session, 'prompt') });
        return ask(message);
      });
    await object.run('inv1', (ctx) => chat(ctx, 'Hello')).result;
    await object.run('inv2', (ctx) => chat(ctx, 'Again')).result;
    expect(spied[0]!.create.mock.calls).toEqual([[{ id: 'ses_main', model: MODEL, agent: 'build' }]]);
    expect(spied[1]!.create).not.toHaveBeenCalled();
    expect(spied.map((s) => s.prompt.mock.calls)).toEqual([
      [[{ sessionID: 'ses_main', id: 'msg_inv1', text: 'Hello', delivery: 'queue', resume: true }]],
      [[{ sessionID: 'ses_main', id: 'msg_inv2', text: 'Again', delivery: 'queue', resume: true }]],
    ]);
  }, 20_000);

  it("[C-6] a tool's call in flight takes the cancellation: its result rejects with the CancelledError, and the turn ends with it", async () => {
    const { object, inTool } = bankDyingIn(bank, [1]);
    const failures: unknown[] = [];
    const tool = (ctx: restate.SessionContext): Plugin.Plugin => ({
      id: 'bank.tools',
      async setup(plugin) {
        const transform = await plugin.tool.transform((editor) => {
          for (const { id } of editor.list()) editor.remove(id);
          editor.add({
            name: 'transfer',
            description: 'Move money.',
            input: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
            options: { codemode: false },
            execute: async (input, { id }) => {
              try {
                return {
                  content: await ctx.rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:${id}` }).transfer(input),
                };
              } catch (error) {
                failures.push(error);
                throw error;
              }
            },
          });
        });
        return () => transform.dispose();
      },
    });
    const first = object.run('inv1', (ctx) =>
      opencodeOf()(ctx, ({ ask, plugins }) => {
        plugins.push(tool(ctx));
        return ask('Please move 5 from 1 to 2');
      }),
    );
    await inTool(1);
    first.cancel();
    await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
    await until(() => failures.length > 0, "the tool's call to fail");
    expect(failures).toEqual([expect.any(restate.CancelledError)]);
    // The integration cancels nothing itself: the call is the driver's to cancel.
    expect(first.cancelled).toEqual([]);
    expect(script.requests).toHaveLength(1);
  }, 20_000);

  it('[C-9] a cancellation after the answer, while no scope is open: OpenCode makes one statement after it, its host’s close releasing its lease, whose failure it ignores, and the invocation answers', async () => {
    const object = objectOf(bank, async () => undefined);
    script.reply = leftModel();
    let after = 0;
    let done = false;
    const fence = {
      get closed() {
        if (done) after++;
        return false;
      },
    };
    const opencode = opencodeOf({ fence });
    const run = object.run('inv1', (ctx) =>
      opencode(ctx, async ({ ask }) => {
        const answer = await ask('Hello');
        done = true;
        run.cancel();
        return answer;
      }),
    );
    expect(await run.result).toBe('Re: Hello');
    expect(after).toBe(1);
  }, 20_000);

  it("[C-9] a cancellation after the answer, while no scope is open: the closure's next read takes it, and the closure rejecting ends the invocation cancelled", async () => {
    const object = objectOf(bank, async () => undefined);
    script.reply = leftModel();
    const opencode = opencodeOf();
    const run = object.run('inv1', (ctx) =>
      opencode(ctx, async ({ ask, messages }) => {
        await ask('Hello');
        run.cancel();
        return messages();
      }),
    );
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
  }, 20_000);
});

describe('an author who names a database of its own `opencode`', () => {
  it("[A-32][T-9] finds OpenCode's boot refusing it with a plain, retryable Error, its own table left as it was", async () => {
    const object = objectOf(bank, async () => undefined);
    await object.run('inv0', async (ctx) => {
      await database(ctx.db, 'opencode').query('CREATE TABLE notes (text TEXT)');
      await database(ctx.db, 'opencode').query("INSERT INTO notes (text) VALUES ('mine')");
    }).result;
    const run = object.run('inv1', (ctx) => opencodeOf()(ctx, ({ ask }) => ask('Hello')));
    await expect(run.result).rejects.toThrow('Database is not empty and has no session table');
    await expect(run.result).rejects.not.toBeInstanceOf(restate.TerminalError);
    expect(script.requests).toHaveLength(0);
    const notes = await object.run('inv2', (ctx) => database(ctx.db, 'opencode').query('SELECT text FROM notes'))
      .result;
    expect(notes).toEqual([{ text: 'mine' }]);
  }, 20_000);
});

describe('answerOf, by rule', () => {
  const earlier = [{ id: 'msg_1', type: 'user', text: 'Hello' }, reply('a1', 'Hi'), idleMarker('i1')];

  it('[T-30] fails with a TerminalError `unanswered: <outcome>` for a turn that went idle with another outcome', async () => {
    const failed = answerOf(
      holding([
        ...earlier,
        { id: 'msg_2', type: 'user' },
        reply('a2', 'Partial'),
        { id: 'i2', type: 'idle', outcome: 'failed' },
      ]),
      SESSION,
      'msg_2',
    );
    await expect(failed).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(failed).rejects.toThrow(/^unanswered: failed$/);
  });

  it("[T-30] waits on `session.wait` and lists again until the turn's idle marker is there", async () => {
    let lists = 0;
    let waits = 0;
    const running = [...earlier, { id: 'msg_2', type: 'user' }, reply('a2', 'Done')];
    const host = {
      call: (value: unknown) => value,
      client: {
        session: { wait: () => Promise.resolve(void waits++) },
        message: {
          list: () => Promise.resolve({ data: ++lists < 4 ? running : [...running, idleMarker('i2')], cursor: {} }),
        },
      },
    } as unknown as Host;
    expect(await answerOf(host, SESSION, 'msg_2')).toBe('Done');
    expect([waits, lists]).toEqual([4, 4]);
  });
});

describe('stoppedBy, by rule', () => {
  it("[C-3] ends its wait with the interrupt's error when the interrupt fails", async () => {
    const object = objectOf(bank, async () => undefined);
    const interrupts: unknown[] = [];
    const run = object.run('inv1', async (ctx) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const host = {
        call: (value: unknown) => value,
        client: {
          session: {
            interrupt: (input: unknown) => {
              interrupts.push(input);
              return Promise.reject(new Error('the interrupt failed'));
            },
          },
        },
      } as unknown as Host;
      // A turn that never ends: only the interrupt's failure ends the wait.
      const waiting = stoppedBy(ctx, host, 'ses_x', () => new Promise<never>(() => {}));
      run.cancel();
      return waiting.catch((error: unknown) => error);
    });
    expect(await run.result).toEqual(new Error('the interrupt failed'));
    expect(interrupts).toEqual([{ sessionID: 'ses_x' }]);
  });
});

describe('OpenCode, a reply begun when the cancellation comes', () => {
  it('[C-3][A-27] the response had streamed part of its reply: the interrupt stops it, and the history keeps that part', async () => {
    script.lead = 'Partly said';
    const requested = Promise.withResolvers<void>();
    script.reply = (_request, signal) => {
      requested.resolve();
      return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
    };
    const object = objectOf(bank, async () => 'moved 5');
    const opencode = opencodeOf();
    let commits = 0;
    const run = object.run('inv1', (ctx) => opencode(ctx, ({ ask }) => ask('Hello')), {
      onSync: async () => void commits++,
    });
    await requested.promise;
    const begun = commits;
    // OpenCode stores the reply begun in a commit of its own after the request went out.
    await until(() => commits > begun, 'a commit after the request went out');
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    script.reply = teller;
    expect(await object.run('inv2', historyOn(opencode)).result).toEqual(['user: Hello', 'assistant: Partly said']);
  });
});
