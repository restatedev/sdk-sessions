// The turns of turns.ts with a real model, for what a scripted model cannot
// show: that a provider accepts the histories the integrations leave behind,
// a cut-off tool call's above all. Not in CI: it needs OPENAI_API_KEY, and
// without it says so and exits 0. The key reaches the service processes
// through their environment only; nothing here prints, logs or writes it or
// the environment, and the run ends by checking that no service's log holds it.
//
//   OPENAI_API_KEY=… pnpm --filter e2e real-model
//
// A session object per integration, wired to the provider as its example in
// packages/examples/basic is (the same model ids and options), with one tool,
// `nap`, which calls a slow callee (NAP_SECONDS) with the example's
// idempotency key, in `ctx.suspendable` for pi and LangGraph (OpenCode cannot
// suspend a tool's call: U-6), and a `history` handler (a view for
// LangGraph). Each runs in a process of its own (`node real-model.ts serve
// <name>`), which a check kills. Restate keeps its default inactivity timeout
// (a minute) and the services their default heartbeat, so the ten-second call
// never suspends: a cancellation during it reaches the callee (C-6), which is
// what check 4 needs.
//
// Checks, per integration, side by side:
//   1. a turn that uses the tool is answered; the callee ran once;
//   2. a follow-up is answered and refers to the first; the history reads both;
//   3. cancelled while the model writes a long answer: ends cancelled; a
//      follow-up is answered;
//   4. cancelled while the tool's call is in flight: ends cancelled, the
//      callee cancelled; a follow-up is answered (the provider accepts the
//      history the cut-off call left);
//   5. the service killed while the tool's call is in flight, started again:
//      the turn is answered.
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, openSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as restate from '@restatedev/sessions';
import { contentText } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { ChatOpenAI } from '@langchain/openai';
import type { Plugin } from '@opencode/plugin';
import { z } from 'zod';
import { withPi } from '@restatedev/agents/pi';
import { withLangGraph } from '@restatedev/agents/langgraph';
import { type OpenCodeMessage, withOpenCode } from '@restatedev/agents/opencode';
import { spawnServer } from './restate-server.ts';
import {
  ADMIN,
  admin,
  cancelledFailure,
  check,
  labelled,
  ended,
  healthy,
  invocation,
  invocations,
  listens,
  outcome,
  post,
  type Reply,
  refuseRunningServer,
  until,
} from './turn-support.ts';

/** How long the tool's callee takes, in seconds. */
const NAP_SECONDS = 10;
/** Ms: how long a turn may take. */
const TURN_MS = 180_000;
/** Ms: how long the model is given to be writing its long answer before the cancellation (check 3). */
const WRITING_MS = 4000;

// --- The services

/** The callee of `name`'s tool: `nap` waits `seconds`, stoppable, so that a cancellation ends it at once, as cancelled. */
const napperOf = <P extends string>(name: P) =>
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
        return `Napped ${seconds} s, and rested`;
      },
    },
  });

const NAP = 'Takes a nap of about ten seconds. Call it whenever the user asks you to nap.';

// pi, wired as examples/basic/pi.ts.
const piNapper = napperOf('RealPiNap');
const piModels = createModels();
piModels.setProvider(openaiProvider());
const pi = withPi({
  models: piModels,
  agent: { model: { provider: 'openai', modelId: 'gpt-6-sol' } },
  tools: (ctx) => [
    defineTool({
      name: 'nap',
      description: NAP,
      parameters: obj({}),
      replay: 'safe',
      execute: async (_args, { callId }) => {
        const idempotencyKey = `${ctx.request.id}:${callId}`;
        const napped = await ctx.suspendable(() => ctx.rpc(piNapper, ctx.key, { idempotencyKey }).nap(NAP_SECONDS));
        return { output: [{ type: 'text', text: napped }] };
      },
    }),
  ],
});
const realPi = restate.sessionObject({
  name: 'RealPi',
  handlers: {
    chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)),
    history: (ctx) =>
      pi(ctx, async ({ messages }) =>
        (await messages()).map((m) => ({ role: m.role, text: 'content' in m ? contentText(m.content, '') : '' })),
      ),
  },
});

// LangGraph, wired as examples/basic/langgraph.ts.
const langGraphNapper = napperOf('RealLangGraphNap');
const model = new ChatOpenAI({ model: 'gpt-6-sol', useResponsesApi: true });
const langgraph = withLangGraph({
  app: (ctx, checkpointer) => {
    const nap = tool(
      async (_input, { toolCall }) => {
        if (!toolCall?.id) throw new Error('a tool call without an id');
        const idempotencyKey = `${ctx.key}:${toolCall.id}`;
        return ctx.suspendable(() => ctx.rpc(langGraphNapper, ctx.key, { idempotencyKey }).nap(NAP_SECONDS));
      },
      { name: 'nap', description: NAP, schema: z.object({}) },
    );
    const tools = [nap];
    return new StateGraph(MessagesAnnotation)
      .addNode('model', async ({ messages }) => ({ messages: [await model.bindTools(tools).invoke(messages)] }))
      .addNode('tools', new ToolNode(tools))
      .addEdge('__start__', 'model')
      .addConditionalEdges('model', toolsCondition)
      .addEdge('tools', 'model')
      .compile({ checkpointer });
  },
});
const realLangGraph = restate.sessionObject({
  name: 'RealLangGraph',
  handlers: {
    chat: (ctx, message: string) => langgraph(ctx, ({ ask }) => ask(message)),
  },
  views: {
    history: (ctx) =>
      langgraph(ctx, async ({ messages }) => (await messages()).map((m) => ({ role: m.getType(), text: m.text }))),
  },
});

// OpenCode, wired as examples/basic/opencode.ts.
const openCodeNapper = napperOf('RealOpenCodeNap');
const napTools = (ctx: restate.SessionContext): Plugin.Plugin => ({
  id: 'real.tools',
  async setup(plugin) {
    const transform = await plugin.tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'nap',
        description: NAP,
        input: z.object({}),
        options: { codemode: false },
        execute: async (input) => {
          const idempotencyKey = `${ctx.request.id}:${JSON.stringify(input)}`;
          return { content: await ctx.rpc(openCodeNapper, ctx.key, { idempotencyKey }).nap(NAP_SECONDS) };
        },
      });
    });
    return () => transform.dispose();
  },
});
const opencode = withOpenCode({
  config: { default_agent: 'build' },
  model: { providerID: 'openai', id: 'gpt-6-sol' },
  agent: 'build',
  plugins: (ctx) => [napTools(ctx)],
});
const textOf = (m: OpenCodeMessage) =>
  m.text ?? (m.content ?? []).flatMap((c) => (c.type === 'text' && c.text ? [c.text] : [])).join('');
const realOpenCode = restate.sessionObject({
  name: 'RealOpenCode',
  handlers: {
    chat: (ctx, message: string) => opencode(ctx, ({ ask }) => ask(message)),
    history: (ctx) =>
      opencode(ctx, async ({ messages }) =>
        (await messages()).flatMap((m) =>
          m.type === 'user' || m.type === 'assistant' ? [{ role: m.type, text: textOf(m) }] : [],
        ),
      ),
  },
});

interface Framework {
  name: 'pi' | 'LangGraph' | 'OpenCode';
  service: string;
  napper: string;
  port: number;
  services: Parameters<typeof restate.serve>;
  child?: ChildProcess;
}

const frameworks: Framework[] = [
  { name: 'pi', service: 'RealPi', napper: 'RealPiNap', port: 9188, services: [realPi, piNapper] },
  {
    name: 'LangGraph',
    service: 'RealLangGraph',
    napper: 'RealLangGraphNap',
    port: 9189,
    services: [realLangGraph, langGraphNapper],
  },
  {
    name: 'OpenCode',
    service: 'RealOpenCode',
    napper: 'RealOpenCodeNap',
    port: 9190,
    services: [realOpenCode, openCodeNapper],
  },
];

/** A turn's answer: a non-empty text. */
const answerOf = ({ status, text }: Reply, what: string) => {
  assert.equal(status, 200, `${what}: ${status} ${text.slice(0, 300)}`);
  const answer = JSON.parse(text) as string;
  assert.ok(typeof answer === 'string' && answer.trim() !== '', `${what}: an empty answer`);
  return answer;
};
/** Send `message` to `fw` at `k`: its invocation id once Restate shows it, and its reply. */
const send = async (fw: Framework, k: string, message: string) => {
  const before = (await invocations(fw.service, k)).length;
  const reply = post(`${fw.service}/${k}/chat`, message, TURN_MS);
  const id = await until(`the invocation of ${fw.service}/${k}/chat`, 10_000, async () => {
    return (await invocations(fw.service, k))[before]?.id;
  });
  return { id, reply };
};
const ask = async (fw: Framework, k: string, message: string) =>
  answerOf(await (await send(fw, k, message)).reply, message);
const history = async (fw: Framework, k: string) => {
  const r = await post(`${fw.service}/${k}/history`, null, 60_000);
  assert.equal(r.status, 200, `history: ${r.status} ${r.text.slice(0, 300)}`);
  return JSON.parse(r.text) as { role: string; text: string }[];
};
const calls = (fw: Framework, k: string) => invocations(fw.napper, k, 'nap');
const calling = (fw: Framework, k: string) =>
  until(`the tool's call ${fw.napper}/${k}/nap to run`, TURN_MS, async () =>
    (await calls(fw, k)).find((c) => c.status === 'running'),
  );
const cancelled = async (id: string) => {
  await admin(id, 'cancel');
  const row = await ended(id, 60_000, 'the cancelled turn to end');
  assert.ok(cancelledFailure(row), `ended cancelled: ${row.completion_result} ${row.completion_failure}`);
};

// --- The run

/** A service process: serve `name`'s objects on PORT. */
async function serveOne(name: string | undefined) {
  const fw = frameworks.find((f) => f.name === name);
  if (!fw) throw new Error(`serve what? ${frameworks.map((f) => f.name).join(', ')}`);
  await restate.serve(...fw.services);
}

async function run() {
  const key = process.env.OPENAI_API_KEY;
  if (!key) {
    console.log('real-model: OPENAI_API_KEY is not set, so nothing ran');
    return 0;
  }
  const started = Date.now();
  await refuseRunningServer();
  const dir = mkdtempSync(join(tmpdir(), 'restate-sessions-real-model-'));
  console.error(`logs in ${dir}`);
  const logOf = (name: string) => join(dir, `${name}.log`);
  // Restate gets the environment without the key, which only the services need.
  const withoutKey = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'OPENAI_API_KEY'));
  const server = spawnServer(['--base-dir', join(dir, 'server')], {
    env: { ...withoutKey, RESTATE_BIND_IP: '127.0.0.1', RESTATE_LISTEN_MODE: 'tcp' },
    stdio: ['ignore', openSync(logOf('server'), 'a'), openSync(logOf('server'), 'a')],
  });
  process.on('exit', () => {
    server.kill('SIGKILL');
    for (const fw of frameworks) fw.child?.kill('SIGKILL');
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(1));

  const startService = async (fw: Framework) => {
    const log = openSync(logOf(fw.name), 'a');
    // The key reaches the service through its environment, and only so.
    fw.child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'serve', fw.name], {
      env: { ...process.env, PORT: String(fw.port) },
      stdio: ['ignore', log, log],
    });
    await listens(fw.port, `${fw.name}'s service`);
  };
  const restartService = async (fw: Framework) => {
    const child = fw.child!;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
    await startService(fw);
  };

  await healthy();
  await Promise.all(frameworks.map(startService));
  for (const fw of frameworks) {
    const r = await fetch(`${ADMIN}/deployments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uri: `http://127.0.0.1:${fw.port}`, force: true }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`registering ${fw.name}: ${r.status} ${await r.text()}`);
  }

  const NAP_ASK = 'Please take a nap with the nap tool, then tell me in one sentence that you are rested.';
  const OK = 'Reply with only the word OK.';

  const checks = async (fw: Framework) => {
    const name = (label: string) => labelled(fw.name, label);
    let first = false;
    await check(name('[T-2, T-11, T-21] a turn that uses the tool is answered; the callee ran once'), async () => {
      await ask(fw, 'r1', NAP_ASK);
      const ran = await calls(fw, 'r1');
      assert.equal(ran.length, 1, `invocations of the callee: ${JSON.stringify(ran)}`);
      assert.equal(ran[0]!.completion_result, 'success', 'the callee ran to its end');
      first = true;
    });
    await check(
      name('[T-6, T-8, A-26] a follow-up is answered and refers to the first; the history reads both'),
      async () => {
        assert.ok(first, 'the first turn was not answered');
        const answer = await ask(fw, 'r1', 'What did you do just before answering me? One short sentence.');
        assert.match(answer, /nap|rest|sle/i, `refers to the nap: ${answer}`);
        const said = (await history(fw, 'r1')).filter((m) => ['user', 'human'].includes(m.role));
        assert.ok(
          said.some((m) => m.text.includes('nap tool')) && said.some((m) => m.text.includes('just before')),
          `both messages: ${JSON.stringify(said)}`,
        );
      },
    );
    await check(
      name('[C-1, C-2, C-10] cancelled while the model writes a long answer: ends cancelled; a follow-up is answered'),
      async () => {
        const sent = await send(
          fw,
          'r3',
          'Write an essay of about 1500 words on the history of bridges. Do not use any tool.',
        );
        await until('the turn running', 30_000, async () => (await invocation(sent.id))?.status === 'running');
        // The provider streams the answer for a while; nothing here can see the stream begin.
        await new Promise((resolve) => setTimeout(resolve, WRITING_MS));
        await cancelled(sent.id);
        await ask(fw, 'r3', OK);
      },
    );
    await check(
      name(
        "[C-6, C-10, T-26, A-26] cancelled while the tool's call is in flight: ends cancelled, the callee cancelled; a follow-up is answered",
      ),
      async () => {
        const sent = await send(fw, 'r4', NAP_ASK);
        const call = await calling(fw, 'r4');
        await cancelled(sent.id);
        const callee = await ended(call.id, 30_000, 'the callee to end');
        assert.ok(cancelledFailure(callee), `the callee ended cancelled: ${callee.completion_failure}`);
        await ask(fw, 'r4', OK);
      },
    );
    await check(
      name(
        "[T-12, T-14, T-23] the service killed while the tool's call is in flight, started again: the turn is answered",
      ),
      async () => {
        const sent = await send(fw, 'r5', NAP_ASK);
        await calling(fw, 'r5');
        await restartService(fw);
        answerOf(await sent.reply, 'the turn');
      },
    );
  };

  await Promise.all(frameworks.map(checks));
  await check('[-] the key is in no service log', async () => {
    // A count only: the key itself is never printed.
    const holding = ['server', ...frameworks.map((f) => f.name)].filter((n) =>
      readFileSync(logOf(n), 'utf8').includes(key),
    );
    assert.deepEqual(holding, [], 'logs holding the key');
  });
  const took = Math.round((Date.now() - started) / 1000);
  console.log(
    outcome.failures.length === 0
      ? `\nall ${outcome.passed} checks passed in ${took} s`
      : `\n${outcome.failures.length} FAILED, ${outcome.passed} passed, in ${took} s (logs in ${dir}):\n  ${outcome.failures.join('\n  ')}`,
  );
  return outcome.failures.length === 0 ? 0 : 1;
}

if (process.argv[2] === 'serve') await serveOne(process.argv[3]);
else process.exit(await run());
