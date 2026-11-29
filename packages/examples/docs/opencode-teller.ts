/**
 * OpenCode on a session object: an embedded OpenCode whose `transfer` tool,
 * given by a plugin, moves money through `books`. docs/ai/opencode.md.
 *
 *   OPENAI_API_KEY=… node docs/opencode-teller.ts
 */
import * as restate from '@restatedev/sessions';
import type { Plugin } from '@opencode/plugin';
import { z } from 'zod';
import { type OpenCodeMessage, withOpenCode } from '@restatedev/ai/opencode';
import { books } from './tools-books.ts';

// #region plugin
const tools = (ctx: restate.SessionContext): Plugin.Plugin => ({
  id: 'teller.tools',
  async setup(plugin) {
    const transform = await plugin.tool.transform((editor) => {
      // None of OpenCode's built-in tools.
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'transfer',
        description: 'Move an amount of money from one account to another.',
        input: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
        options: { codemode: false },
        // A call the model makes again after a crash has a new id, and so a new key.
        execute: async (move, { id }) => ({
          content: await ctx.rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:${id}` }).transfer(move),
        }),
      });
    });
    return () => transform.dispose();
  },
});
// #endregion

// #region factory
const opencode = withOpenCode({
  config: { default_agent: 'build' },
  model: { providerID: 'openai', id: 'gpt-6-sol' },
  agent: 'build',
  plugins: (ctx) => [tools(ctx)],
});
// #endregion

const text = (m: OpenCodeMessage) =>
  (m.content ?? []).flatMap((c) => (c.type === 'text' && c.text ? [c.text] : [])).join('');

const teller = restate.sessionObject({
  name: 'opencode_teller',
  handlers: {
    // #region chat
    chat: (ctx, message: string) => opencode(ctx, ({ ask }) => ask(message)),
    // #endregion
    // #region history
    history: (ctx) =>
      opencode(ctx, async ({ messages }) =>
        (await messages()).flatMap((m) =>
          m.type === 'user' || m.type === 'assistant' ? [{ role: m.type, text: m.text ?? text(m) }] : [],
        ),
      ),
    // #endregion
  },
});

await restate.serve(teller, books);
