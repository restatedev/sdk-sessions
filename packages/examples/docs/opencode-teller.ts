/**
 * OpenCode on a session object: an embedded OpenCode whose `transfer` tool,
 * given by a plugin, moves money through `books`. docs/agents/opencode.md.
 *
 *   OPENAI_API_KEY=… node docs/opencode-teller.ts   # OpenCode's OpenAI provider reads its key from this process's environment
 *   # Restate, in another terminal, from its image: docs/getting-started.md, "Run it"
 *   npx @restatedev/restate -y deployments register http://host.docker.internal:9080
 *   curl localhost:8080/opencode_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
 *   curl localhost:8080/opencode_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
 *   curl localhost:8080/opencode_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'   # the same answer, no second turn
 *   curl -X POST localhost:8080/opencode_teller/alice/history
 *   curl localhost:8080/books/main/moves                      # each transfer, recorded once
 */
import * as restate from '@restatedev/sessions';
import type { Plugin } from '@opencode/plugin';
import { z } from 'zod';
import { type OpenCodeMessage, withOpenCode } from '@restatedev/agents/opencode';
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
        // What OpenCode's resume of a cut-off call keeps: not the call's id, but the invocation and the input.
        execute: async (move) => {
          const idempotencyKey = `${ctx.request.id}:${JSON.stringify(move)}`;
          return { content: await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move) };
        },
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
    // #region request-id
    // The caller's own id (an order number): asked again under it, by a retry or by another invocation, the message
    // gets the answer of its first turn, and makes no second turn.
    chatWithId: (ctx, { id, message }: { id: string; message: string }) =>
      opencode(ctx, ({ ask }) => ask(message, { requestId: id })),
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
