/**
 * A tool that works itself, with nothing to write: `read_page` fetches a web
 * page of the hosts it allows, in pi, LangGraph and OpenCode, each stopped by
 * the signal its framework hands it. docs/agents/tools.md.
 *
 *   OPENAI_API_KEY=… node docs/tools-work.ts
 */
import * as restate from '@restatedev/sessions';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { tool } from '@langchain/core/tools';
import { createReactAgent } from '@langchain/langgraph/prebuilt';
import { ChatOpenAI } from '@langchain/openai';
import type { Plugin } from '@opencode/plugin';
import { z } from 'zod';
import { withPi } from '@restatedev/agents/pi';
import { withLangGraph } from '@restatedev/agents/langgraph';
import { withOpenCode } from '@restatedev/agents/opencode';

const LIMIT = 10_000;
// The model picks the URL: the tools fetch only from the hosts they name.
const HOSTS = new Set(['docs.restate.dev', 'en.wikipedia.org']);

// #region pi
const piReadPage = defineTool({
  name: 'read_page',
  description: 'Read a web page.',
  parameters: obj({ url: str() }),
  replay: 'safe',
  execute: async ({ url }, _api, context) => {
    const target = URL.parse(url);
    if (target?.protocol !== 'https:' || !HOSTS.has(target.hostname)) {
      return { isError: true, output: [{ type: 'text', text: `Only https pages of ${[...HOSTS].join(', ')}.` }] };
    }
    const page = await fetch(target, { signal: context.abortSignal, redirect: 'error' });
    return { output: [{ type: 'text', text: (await page.text()).slice(0, LIMIT) }] };
  },
});
// #endregion

// #region langgraph
const langGraphReadPage = tool(
  async ({ url }, { signal }) => {
    const target = URL.parse(url);
    if (target?.protocol !== 'https:' || !HOSTS.has(target.hostname)) {
      return `Only https pages of ${[...HOSTS].join(', ')}.`;
    }
    const page = await fetch(target, { signal, redirect: 'error' });
    return (await page.text()).slice(0, LIMIT);
  },
  { name: 'read_page', description: 'Read a web page.', schema: z.object({ url: z.string() }) },
);
// #endregion

// #region opencode
const openCodeReadPage: Plugin.Plugin = {
  id: 'reader.tools',
  async setup(plugin) {
    const transform = await plugin.tool.transform((editor) => {
      editor.add({
        name: 'read_page',
        description: 'Read a web page.',
        input: z.object({ url: z.string() }),
        options: { codemode: false },
        execute: async ({ url }, { signal }) => {
          const target = URL.parse(url);
          if (target?.protocol !== 'https:' || !HOSTS.has(target.hostname)) {
            return { content: `Only https pages of ${[...HOSTS].join(', ')}.` };
          }
          const page = await fetch(target, { signal, redirect: 'error' });
          return { content: (await page.text()).slice(0, LIMIT) };
        },
      });
    });
    return () => transform.dispose();
  },
};
// #endregion

const models = createModels();
models.setProvider(openaiProvider());
const pi = withPi({
  models,
  agent: { model: { provider: 'openai', modelId: 'gpt-6-sol' } },
  tools: () => [piReadPage],
});

const llm = new ChatOpenAI({ model: 'gpt-6-sol', useResponsesApi: true });
const langgraph = withLangGraph({
  app: (_ctx, checkpointer) => createReactAgent({ llm, tools: [langGraphReadPage], checkpointer }),
});

const opencode = withOpenCode({
  config: { default_agent: 'build' },
  model: { providerID: 'openai', id: 'gpt-6-sol' },
  agent: 'build',
  plugins: [openCodeReadPage],
});

const piReader = restate.sessionObject({
  name: 'pi_reader',
  handlers: { chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)) },
});
const langGraphReader = restate.sessionObject({
  name: 'langgraph_reader',
  handlers: { chat: (ctx, message: string) => langgraph(ctx, ({ ask }) => ask(message)) },
});
const openCodeReader = restate.sessionObject({
  name: 'opencode_reader',
  handlers: { chat: (ctx, message: string) => opencode(ctx, ({ ask }) => ask(message)) },
});
await restate.serve(piReader, langGraphReader, openCodeReader);
