/**
 * pi on a session object: a teller whose `transfer` tool moves money through
 * `books`. docs/integrations/pi.md.
 *
 *   OPENAI_API_KEY=… node docs/pi-teller.ts        # pi's OpenAI provider reads its key from this process's environment
 *   # Restate, in another terminal, from its image: docs/start/first-session.md, "Run it"
 *   npx @restatedev/restate -y deployments register http://host.docker.internal:9080
 *   curl localhost:8080/pi_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
 *   curl localhost:8080/pi_teller/alice/confirm --json '"Please move 3 from account 2 to account 1"'
 *   curl localhost:8080/pi_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
 *   curl localhost:8080/pi_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'   # the same answer, no second turn
 *   curl localhost:8080/pi_teller/alice/history
 *   curl localhost:8080/books/main/moves                      # each transfer, recorded once
 *   curl localhost:8080/pi_teller/alice/reconfigure --json '"gpt-6.1-sol"'
 */
import * as restate from '@restatedev/sessions';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { contentText } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { createRegistry, defineTool, Harness } from '@earendil-works/pi-durable';
import { int, obj } from '@earendil-works/pi-schema';
import { ask, messages, openStorage } from '@restatedev/agents/pi';
import { books } from './tools-books.ts';

// #region tool
const transfer = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    // A call a crash cut off runs again under the same call id.
    replay: 'safe',
    execute: async (move, { callId }) => {
      // The session's key and the call id: the same in every invocation that runs or resumes this call.
      const idempotencyKey = `${ctx.key}:${callId}`;
      const moved = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
      return { output: [{ type: 'text', text: moved }] };
    },
  });
// #endregion

// #region options
const models = createModels();
models.setProvider(openaiProvider());

const agent = { model: { provider: 'openai', modelId: 'gpt-6-sol' } };
const pi = (ctx: restate.SessionContext) => ({ models, agent, tools: [transfer(ctx)] });
// #endregion

const teller = restate.sessionObject({
  name: 'pi_teller',
  handlers: {
    // #region chat
    chat: (ctx, message: string) => ask(ctx, pi(ctx), message),
    // #endregion
    // #region confirm
    // Two turns in one invocation: the second `ask` has an id of its own, the same on every attempt.
    confirm: async (ctx, message: string) => {
      const options = pi(ctx);
      const answer = await ask(ctx, options, message);
      const check = await ask(ctx, options, 'In one line: which accounts and amounts did you just move?', {
        requestId: `${ctx.request.id}:check`,
      });
      return { answer, check };
    },
    // #endregion
    // #region request-id
    // The caller's own id (an order number): asked again under it, by a retry or by another invocation, the message
    // gets the answer of its first submission, once that was answered, and makes no second turn.
    chatWithId: (ctx, { id, message }: { id: string; message: string }) =>
      ask(ctx, pi(ctx), message, { requestId: id }),
    // #endregion
    // #region history
    history: async (ctx) =>
      (await messages(ctx, pi(ctx))).flatMap((m) => {
        if (m.role === 'user') return [{ role: 'user', text: contentText(m.content, '') }];
        // pi's system prompt and the tools' results are left out.
        if (m.role !== 'assistant') return [];
        return m.content.flatMap((c) => {
          if (c.type === 'text' && c.text !== '') return [{ role: 'assistant', text: c.text }];
          return c.type === 'toolCall' ? [{ role: 'tool call', text: c.name }] : [];
        });
      }),
    // #endregion
    // #region reconfigure
    // The `agent` option is what a key's conversation is created with; pi's `configure` changes one that exists.
    reconfigure: async (ctx, modelId: string) => {
      const harness = await Harness.open(
        await openStorage(ctx.db),
        { models, registry: createRegistry() },
        BACKGROUND_CONTEXT,
      );
      try {
        // On a key that has not chatted, this creates the conversation with the default agent first.
        const root = await harness.root(BACKGROUND_CONTEXT, { agent });
        await root.configure({ model: { provider: 'openai', modelId } }, BACKGROUND_CONTEXT);
      } finally {
        await harness.close(BACKGROUND_CONTEXT);
      }
    },
    // #endregion
  },
});

await restate.serve(teller, books);
