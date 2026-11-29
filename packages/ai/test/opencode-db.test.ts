// OpenCode 2.2 on the object's database
// (src/opencode/db.ts), its model scripted (./fakes/opencode.ts). A turn
// whose invocation died in a tool call is RESUMED at the next boot, the crash
// case (`restart: 'resume'`).
//
// An attempt is killed in a tool call that never returns: its fence closes
// (nothing more is stored) and it is abandoned, the execution claim left, as
// a dead process leaves it. The next boot is a new attempt over the same
// state.
//
// `pnpm --filter @restatedev/ai exec vitest run test/opencode-db.test.ts`.
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import type { LanguageModelV3Message } from '@ai-sdk/provider';
import type { Plugin } from '@opencode/plugin';
import type { Database, SqlValue } from '@restatedev/sessions';
import { database } from '@restatedev/sessions/internal';
import { sqlAttempt } from '@restatedev/sessions/test/support';
import type * as Db from '../src/opencode/db.ts';
import { type Fence, type Host, openOpenCode, type OpenOptions } from '../src/opencode/db.ts';
import * as fake from './fakes/opencode.ts';
import type * as SdkEffect from '@opencode/sdk/effect';

const SESSION = 'ses_root' as never;
/** The key's database where OpenCode's tables are. */
const DATABASE = 'restate-ai.opencode';

/** The `transfer` tool's calls, and what it does: by default, it returns at once. */
const tool = {
  executed: [] as string[],
  run: (_callId: string): Promise<string> => Promise.resolve('moved'),
};

/** An OpenCode plugin whose only tool is `transfer`, which does what `tool.run` does. */
const toolsPlugin: Plugin.Plugin = {
  id: 'test.tools',
  async setup(ctx) {
    const transform = await ctx.tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'transfer',
        description: 'Move money',
        input: z.object({ amount: z.number() }),
        options: { codemode: false },
        execute: async (_input, context) => {
          tool.executed.push(context.id);
          return { content: await tool.run(context.id) };
        },
      });
    });
    return () => transform.dispose();
  },
};

/** One attempt of the object's handler, holding OpenCode booted over its database. */
interface Attempt {
  host: Host;
  /** Killed: nothing more is stored, nothing more runs to the end, nothing is torn down. */
  kill(): void;
  /** Closes the host and ends the attempt. */
  end(): Promise<void>;
}

/** The object: its state lives across attempts. */
function object() {
  const map = new Map<string, Uint8Array>();
  let n = 0;
  return {
    /** Boot OpenCode in a new attempt, on its database as `on` gives it (as it is, by default). */
    async boot(options: OpenOptions = {}, on: (db: Database) => Database = (db) => db): Promise<Attempt> {
      const fence: Fence = { closed: false };
      const sql = sqlAttempt({ map, fence, key: 'k', id: `inv${++n}` });
      const opened = Promise.withResolvers<Host>();
      const done = Promise.withResolvers<void>();
      const ended = sql.end(async () => {
        const host = await openOpenCode(on(database(sql.ctx.db, DATABASE)), {
          fence,
          plugins: [fake.scriptedPlugin, toolsPlugin],
          config: { default_agent: 'build' },
          ...options,
        });
        opened.resolve(host);
        await done.promise;
        await host.close();
      });
      ended.catch((error: unknown) => opened.reject(error));
      const host = await opened.promise;
      return {
        host,
        kill: () => {
          fence.closed = true;
          sql.abort();
        },
        end: async () => {
          done.resolve();
          await ended;
        },
      };
    },
  };
}

/** A user message's text, as the model gets it. */
const said = (m: LanguageModelV3Message) => (m.role === 'user' ? fake.textOf(m) : '');

/** The session's messages, oldest first. */
async function messages(host: Host) {
  const all: Record<string, unknown>[] = [];
  for (let cursor: string | undefined; ;) {
    const page: { data: unknown[]; cursor: { next?: string } } = await host.call(
      host.client.message.list(
        cursor === undefined ? { sessionID: SESSION, order: 'asc', limit: 50 } : { sessionID: SESSION, cursor },
      ),
    );
    all.push(...(page.data as Record<string, unknown>[]));
    cursor = page.cursor.next;
    if (cursor === undefined) return all;
  }
}

/** The session's messages, each as `type: summary`, to compare. */
const outline = (all: Record<string, unknown>[]) =>
  all.map((m) => {
    if (m.type === 'user' || m.type === 'synthetic') return `${m.type}: ${String(m.text)}`;
    if (m.type === 'idle') {
      const error = m.error as { message?: string } | undefined;
      return `idle: ${String(m.outcome)}${error ? ` (${error.message})` : ''}`;
    }
    if (m.type !== 'assistant') return String(m.type);
    const parts = (m.content as { type: string; text?: string; id?: string; state?: Record<string, unknown> }[]).map(
      (c) => {
        if (c.type === 'text') return c.text;
        if (c.type !== 'tool') return c.type;
        const state = c.state ?? {};
        const error = state.error as { message?: string } | undefined;
        return `tool ${c.id} ${String(state.status)}${error ? ` (${error.message})` : ''}`;
      },
    );
    return `assistant: ${parts.join(' | ')}`;
  });

/** Until the session runs nothing and its latest message is an idle marker. */
async function idle(host: Host) {
  const until = Date.now() + 10_000;
  for (;;) {
    await host.call(host.client.session.wait({ sessionID: SESSION }));
    const all = await messages(host);
    const active: Record<string, unknown> = await host.call(host.client.session.active());
    if (all.at(-1)?.type === 'idle' && active[SESSION] === undefined) return all;
    if (Date.now() > until) throw new Error(`the session never went idle: ${outline(all).join('\n')}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Submit prompt `id`, as a prompt is: queued, its turn resumed. */
const prompt = (host: Host, id: string, text: string, delivery: 'queue' | 'steer' = 'queue') =>
  host.call(host.client.session.prompt({ sessionID: SESSION, id: `msg_${id}` as never, text, delivery, resume: true }));

/** The model replies to the dead turn's prompt with a transfer, `call_dead`. */
const transferOnMove = (request: fake.Request): fake.Reply => {
  const last = request.prompt.at(-1)!;
  if (said(last) === 'Please move 5')
    return { text: 'On it.', call: { id: 'call_dead', name: 'transfer', input: { amount: 5 } } };
  throw new Error(`unexpected request: ${JSON.stringify(request.prompt)}`);
};

/** The model must not be asked: an ask fails the test (and the step OpenCode runs). */
const unasked: fake.Request[] = [];
const notAsked = (request: fake.Request): fake.Reply => {
  unasked.push(request);
  throw new Error('the model was asked');
};

/**
 * A turn killed in a tool call: the model calls `transfer` (`call_dead`),
 * which never returns, and the attempt dies there, its claim left, as a dead
 * process leaves it: the fence closes, nothing is torn down.
 */
async function killedInATool(o: ReturnType<typeof object>) {
  const first = await o.boot();
  await first.host.call(
    first.host.client.session.create({ id: SESSION, model: fake.MODEL as never, agent: 'build' as never }),
  );
  const started = Promise.withResolvers<void>();
  tool.run = () => {
    started.resolve();
    return new Promise<string>(() => {});
  };
  fake.script.reply = transferOnMove;
  await prompt(first.host, 'dead', 'Please move 5');
  await started.promise;
  // Its tool call's start is stored before the tool runs.
  const before = outline(await messages(first.host));
  first.kill();
  // Closed once the test is done, as a dead process's would be gone.
  onTestFinished(() => first.host.close());
  tool.run = () => Promise.resolve('moved');
  fake.script.reply = notAsked;
  return before;
}

/**
 * The model calls `transfer` for "Please move 5", and while the call runs
 * a second prompt comes, with `delivery`. Gives the model's requests after
 * the tool returned, as the texts of their user messages and tool results.
 */
async function promptedInATool(delivery: 'queue' | 'steer') {
  const o = object();
  const attempt = await o.boot();
  const { host } = attempt;
  await host.call(host.client.session.create({ id: SESSION, model: fake.MODEL as never, agent: 'build' as never }));
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<string>();
  tool.run = () => {
    started.resolve();
    return gate.promise;
  };
  fake.script.reply = (request) => {
    const last = request.prompt.at(-1)!;
    if (said(last) === 'Please move 5') return { call: { id: 'call_1', name: 'transfer', input: { amount: 5 } } };
    if (last.role === 'tool') return { text: `Done: ${fake.textOf(last)}` };
    return { text: `Heard: ${said(last)}` };
  };
  await prompt(host, 'first', 'Please move 5');
  await started.promise;
  await prompt(host, 'second', 'And say hi', delivery);
  gate.resolve('moved');
  const all = outline(await idle(host));
  await attempt.end();
  const steps = fake.script.requests.slice(1).map((r) =>
    r.prompt
      .filter((m) => m.role === 'user' || m.role === 'tool')
      .map((m) => fake.textOf(m))
      .slice(1),
  );
  return { all, steps };
}

beforeEach(() => {
  fake.script.requests.length = 0;
  fake.script.signals.length = 0;
  fake.script.response = 'streams';
  fake.script.ownFetch = undefined;
  fake.script.reply = notAsked;
  unasked.length = 0;
  tool.executed.length = 0;
  tool.run = () => Promise.resolve('moved');
});

describe('OpenCode on the object database: a killed turn, resumed', () => {
  it('stores the killed turn as a running tool call, its claim left', async () => {
    const o = object();
    expect(await killedInATool(o)).toEqual(['user: Please move 5', 'assistant: On it. | tool call_dead running']);
    expect(tool.executed).toEqual(['call_dead']);
  });

  // b. The crash case: a turn killed in a tool call, the next boot resumes it.
  it('[T-28][T-32][A-28] b: resumes a crashed turn: the model is asked, and the turn finishes', async () => {
    const o = object();
    await killedInATool(o);
    const asked = fake.script.requests.length;
    fake.script.reply = (request) => {
      const last = request.prompt.at(-1)!;
      if (fake.CONTINUE.test(said(last))) return { text: 'Done, after the restart' };
      return notAsked(request);
    };
    const second = await o.boot({ restart: 'resume' });
    await second.host.swept;
    const all = outline(await idle(second.host));
    expect(unasked).toEqual([]);
    expect(fake.script.requests.length).toBe(asked + 1);
    expect(all).toEqual([
      'user: Please move 5',
      'assistant: On it. | tool call_dead error (Tool execution interrupted: transfer)',
      expect.stringMatching(/^synthetic: The server restarted while you were working/),
      'assistant: Done, after the restart',
      'idle: succeeded',
    ]);
    await second.end();
  }, 60_000);

  // d. The inbox: a prompt queued while a drain runs joins that turn at its next step.

  // Observed: 'queue' waits for the turn's end. The drain promotes only
  // steers at a step boundary mid-turn (`advanceToStep` asks for "steer"
  // while continuing); a queued prompt is promoted at the idle boundary,
  // after the turn's last step, as a new turn in the same drain (step 1, no
  // idle marker between). The model's step after the tool result does not
  // see it: steps are [['moved'], ['moved', 'And say hi']], and the session
  // reads user, assistant(call), assistant('Done: moved'), user('And say
  // hi'), assistant, idle.
  it.fails("d: a prompt queued (delivery 'queue') while a drain runs joins that turn at its next step", async () => {
    const { steps } = await promptedInATool('queue');
    // The model's next step, after the tool result, has the second prompt.
    expect(steps[0]).toEqual(['moved', 'And say hi']);
  }, 60_000);

  it("d (steer): a prompt steered (delivery 'steer') while a drain runs joins that turn at its next step", async () => {
    const { all, steps } = await promptedInATool('steer');
    expect(steps[0]).toEqual(['moved', 'And say hi']);
    expect(all).toEqual([
      'user: Please move 5',
      'assistant: tool call_1 completed',
      'user: And say hi',
      'assistant: Heard: And say hi',
      'idle: succeeded',
    ]);
  }, 60_000);

  it("[A-30] d (queue), as observed: a queued prompt starts after the turn's last step, in the same drain", async () => {
    const { all, steps } = await promptedInATool('queue');
    expect(steps).toEqual([['moved'], ['moved', 'And say hi']]);
    expect(all).toEqual([
      'user: Please move 5',
      'assistant: tool call_1 completed',
      'assistant: Done: moved',
      'user: And say hi',
      'assistant: Heard: And say hi',
      'idle: succeeded',
    ]);
  }, 60_000);
});

describe('OpenCode on the object database: the host', () => {
  it('a sweep the close cuts off is no unhandled rejection, and rejects for a caller that awaits it', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', record);
    // The sweep's first read (of OpenCode's `job` table) is held until the host has closed.
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const hold = async (sql: string) => {
      if (/\bfrom "job"/i.test(sql)) {
        reached.resolve();
        await release.promise;
      }
    };
    const holding = (db: Database): Database =>
      Object.create(db, {
        query: { value: async (sql: string, params?: SqlValue[]) => (await hold(sql), db.query(sql, params)) },
        values: { value: async (sql: string, params?: SqlValue[]) => (await hold(sql), db.values(sql, params)) },
      }) as Database;
    try {
      const attempt = await object().boot({ restart: 'resume' }, holding);
      const { swept } = attempt.host;
      const timer = setTimeout(() => reached.reject(new Error("the sweep never read OpenCode's job table")), 10_000);
      await reached.promise.finally(() => clearTimeout(timer));
      await attempt.end();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
      await expect(swept).rejects.toBeDefined();
    } finally {
      release.resolve();
      process.off('unhandledRejection', record);
    }
  }, 60_000);

  // OpenCode 2.2.7's `create` disposes of its own runtime when its host fails to boot; this is a failure after
  // it acquired its host (its release then on our scope), with a request of OpenCode's out.
  it('[T-36] a boot that fails closes what it opened, and aborts the requests it made', async () => {
    const released: string[] = [];
    let signal: AbortSignal | undefined;
    vi.resetModules();
    vi.doMock('@opencode/sdk/effect', async (importOriginal) => {
      const original = await importOriginal<typeof SdkEffect>();
      const { Effect } = await import('effect');
      const create = (options: { fetch: typeof globalThis.fetch }) =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Effect.sync(() => void released.push('host')));
          void options.fetch('http://opencode.test/');
          return yield* Effect.fail(new Error('the boot failed'));
        });
      return { ...original, OpenCode: { ...original.OpenCode, create } };
    });
    try {
      const failing: typeof Db = await import('../src/opencode/db.ts');
      const sql = sqlAttempt({ map: new Map(), fence: { closed: false }, key: 'k', id: 'inv' });
      const booted = sql.end(() =>
        failing.openOpenCode(database(sql.ctx.db, DATABASE), {
          fetch: (_input, init) => {
            signal = init?.signal ?? undefined;
            return new Promise<Response>(() => {});
          },
        }),
      );
      await expect(booted).rejects.toThrow('the boot failed');
      expect(released).toEqual(['host']);
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.doUnmock('@opencode/sdk/effect');
      vi.resetModules();
    }
  }, 60_000);
});

/** Until `condition` holds, polling, or fail after 10 s. */
async function eventually(condition: () => boolean, what: string) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`waited for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A model whose replies hang until their signal aborts: the signal each request got, and whether it aborted. */
function hanging() {
  const signals: (AbortSignal | undefined)[] = [];
  fake.script.reply = (_request, signal) => {
    signals.push(signal);
    return new Promise<never>((_resolve, reject) =>
      signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true }),
    );
  };
  return signals;
}

/** A new attempt with a session created, and prompt `msg_first` ("Hello") submitted. */
async function prompted(options: OpenOptions = {}) {
  const attempt = await object().boot(options);
  const { host } = attempt;
  await host.call(host.client.session.create({ id: SESSION, model: fake.MODEL as never, agent: 'build' as never }));
  await prompt(host, 'first', 'Hello');
  return attempt;
}

describe('OpenCode as installed: a turn stopped', () => {
  it('[A-29][C-3] session.interrupt cancels a streaming response and stores the turn as interrupted', async () => {
    const signals = hanging();
    const attempt = await prompted();
    await eventually(() => signals.length === 1, 'the model request');
    await attempt.host.call(attempt.host.client.session.interrupt({ sessionID: SESSION }));
    const all = outline(await idle(attempt.host));
    expect(signals[0]?.aborted).toBe(true);
    expect(all.at(-1)).toBe('idle: interrupted');
    expect(all[0]).toBe('user: Hello');
    await attempt.end();
  }, 20_000);

  it("[A-31][T-36][C-3] a request not yet streaming gets no signal of OpenCode's: the interrupt leaves it, and the host's close aborts it through the fetch", async () => {
    fake.script.response = 'waits';
    const signals = hanging();
    const fetched: (AbortSignal | undefined)[] = [];
    const attempt = await prompted({
      fetch: (input, init) => {
        fetched.push(init?.signal ?? undefined);
        return fake.scriptedFetch(input, init);
      },
    });
    await eventually(() => signals.length === 1, 'the model request');
    // OpenCode gave `doStream` no abort signal: the request has only the one the host's fetch adds.
    expect(fake.script.signals).toEqual([undefined]);
    expect(fetched).toHaveLength(1);
    expect(signals[0]).toBe(fetched[0]);
    await attempt.host.call(attempt.host.client.session.interrupt({ sessionID: SESSION }));
    expect(outline(await idle(attempt.host)).at(-1)).toBe('idle: interrupted');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(signals[0]!.aborted).toBe(false);
    await attempt.end();
    expect(signals[0]!.aborted).toBe(true);
    expect(String(signals[0]!.reason)).toMatch(/the OpenCode host closed/);
  }, 20_000);

  it("[A-31][T-36] a request made through a provider's own fetch gets no signal at all: the host's close does not reach it", async () => {
    fake.script.response = 'waits';
    const signals = hanging();
    const hostFetches: unknown[] = [];
    const own: (AbortSignal | undefined)[] = [];
    fake.script.ownFetch = (input, init) => {
      own.push(init?.signal ?? undefined);
      return fake.scriptedFetch(input, init);
    };
    const attempt = await prompted({
      fetch: (input, init) => {
        hostFetches.push(input);
        return fake.scriptedFetch(input, init);
      },
    });
    await eventually(() => signals.length === 1, 'the model request');
    expect(own).toEqual([undefined]);
    expect(signals).toEqual([undefined]);
    await attempt.end();
    expect(hostFetches).toEqual([]);
  }, 20_000);
});

describe('OpenCode as installed: a host closed during a request not yet streaming', () => {
  it('[T-36][A-28] interrupts the turn before it aborts the request: the step is stored as interrupted, not as a failed request, and the turn stays claimed', async () => {
    fake.script.response = 'waits';
    const signals = hanging();
    const o = object();
    const first = await o.boot({ fetch: fake.scriptedFetch });
    await first.host.call(
      first.host.client.session.create({ id: SESSION, model: fake.MODEL as never, agent: 'build' as never }),
    );
    await prompt(first.host, 'first', 'Hello');
    await eventually(() => signals.length === 1, 'the model request');
    await first.end();
    expect(signals[0]!.aborted).toBe(true);
    // Read without resuming: the turn as the close left it.
    const reader = await o.boot({ restart: 'none' });
    const stored = await messages(reader.host);
    await reader.end();
    // The step the request began, ended as interrupted, not as a failed request.
    expect(outline(stored)).toEqual(['user: Hello', 'assistant: ']);
    expect(stored.map((m) => m.error)).toEqual([undefined, { type: 'aborted', message: 'Step interrupted' }]);
    expect(fake.script.requests).toHaveLength(1);
    // Still claimed: a boot that resumes asks the model to continue.
    fake.script.response = 'streams';
    fake.script.reply = (request) => {
      if (fake.CONTINUE.test(said(request.prompt.at(-1)!))) return { text: 'Continued' };
      return notAsked(request);
    };
    const resumed = await o.boot();
    await resumed.host.swept;
    expect(outline(await idle(resumed.host)).slice(-2)).toEqual(['assistant: Continued', 'idle: succeeded']);
    await resumed.end();
  }, 20_000);
});

describe('OpenCode as installed: waiting for a turn', () => {
  it('[A-40] session.wait returns only once the turn has ended, and the listed messages then end with its idle marker', async () => {
    const answer = Promise.withResolvers<fake.Reply>();
    let asked = 0;
    fake.script.reply = () => {
      asked++;
      return answer.promise;
    };
    const attempt = await prompted();
    const { host } = attempt;
    await eventually(() => asked === 1, 'the model request');
    let waited = false;
    const wait = host.call(host.client.session.wait({ sessionID: SESSION })).then(() => (waited = true));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(waited).toBe(false);
    answer.resolve({ text: 'Hi' });
    await wait;
    expect(outline(await messages(host))).toEqual(['user: Hello', 'assistant: Hi', 'idle: succeeded']);
    await attempt.end();
  }, 20_000);
});

describe('OpenCode as installed: waiting for a turn just submitted', () => {
  it('[A-40] session.wait started as the submit returns, before the turn took the prompt up, returns only once the turn has ended', async () => {
    const answer = Promise.withResolvers<fake.Reply>();
    let asked = 0;
    fake.script.reply = () => {
      asked++;
      return answer.promise;
    };
    const attempt = await object().boot();
    const { host } = attempt;
    await host.call(host.client.session.create({ id: SESSION, model: fake.MODEL as never, agent: 'build' as never }));
    await prompt(host, 'first', 'Hello');
    let waited = false;
    const wait = host.call(host.client.session.wait({ sessionID: SESSION })).then(() => (waited = true));
    await eventually(() => asked === 1, 'the model request');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(waited).toBe(false);
    answer.resolve({ text: 'Hi' });
    await wait;
    expect(outline(await messages(host))).toEqual(['user: Hello', 'assistant: Hi', 'idle: succeeded']);
    await attempt.end();
  }, 20_000);
});

describe('OpenCode as installed: resumes', () => {
  it("[T-28][A-28] resumes a turn left claimed however often it was resumed before: eleven resumes, past OpenCode's default of ten", async () => {
    const o = object();
    await killedInATool(o);
    // Each resumed step is cut off in its model request, ten times.
    for (let resumes = 1; resumes <= 10; resumes++) {
      const asked = fake.script.requests.length;
      const signals = hanging();
      const attempt = await o.boot();
      await eventually(() => signals.length === 1, `resume ${resumes}'s model request`);
      expect(fake.script.requests.length).toBe(asked + 1);
      attempt.kill();
      onTestFinished(() => attempt.host.close());
    }
    fake.script.reply = (request) => {
      if (fake.CONTINUE.test(said(request.prompt.at(-1)!))) return { text: 'Done, at last' };
      return notAsked(request);
    };
    const last = await o.boot();
    await last.host.swept;
    const all = outline(await idle(last.host));
    expect(all.slice(-2)).toEqual(['assistant: Done, at last', 'idle: succeeded']);
    expect(all.filter((m) => m.startsWith('synthetic: The server restarted'))).toHaveLength(11);
    await last.end();
  }, 30_000);
});
