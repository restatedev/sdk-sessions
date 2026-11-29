// `withLangGraph`: a LangGraph app on a session object, configured once at
// module scope, and handed to each invocation's closure as `ask`, `messages`,
// the app and its run's config. The app is built for the invocation on first
// use, with a checkpointer on the key's database, as langgraph/index.ts
// describes. In a view, the closure only reads.
import { type AIMessage, type BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { StateSnapshot } from '@langchain/langgraph';
import * as restate from '@restatedev/sessions';
import { SqlCheckpointSaver } from './checkpointer.ts';
import { terminalOf } from './errors.ts';
import { KeepRunAlive } from './keepalive.ts';

/** What `withLangGraph` uses of an app: a compiled graph whose state has `messages`. */
interface MessagesApp {
  checkpointer?: unknown;
  getState(config: RunnableConfig): Promise<StateSnapshot>;
  invoke(input: { messages: BaseMessage[] } | null, config: RunnableConfig): Promise<{ messages: BaseMessage[] }>;
}

/** The content of the answer to a tool call a turn left open. */
const CUT_OFF = 'This tool call was cancelled before it finished.';

/**
 * An error answer to each tool call in `messages` that no tool message answers, in order: what a turn cut off in a
 * tool call left. A model provider rejects a request that holds an unanswered call.
 */
function answersToOpenCalls(messages: BaseMessage[]): ToolMessage[] {
  const answered = new Set(messages.flatMap((m) => (ToolMessage.isInstance(m) ? [m.tool_call_id] : [])));
  return messages
    .flatMap((m) => (m.getType() === 'ai' ? ((m as AIMessage).tool_calls ?? []) : []))
    .filter((call) => call.id !== undefined && !answered.has(call.id))
    .map((call) => new ToolMessage({ tool_call_id: call.id!, status: 'error', content: CUT_OFF }));
}

/** `withLangGraph`'s options. */
export type LangGraphOptions<App extends MessagesApp> = {
  /**
   * This invocation's app, compiled with `checkpointer`: `graph.compile({ checkpointer })`, or
   * `createReactAgent({ llm, tools, checkpointer })`. LangGraph binds tools as the graph is built, so tools that
   * need `ctx` are made here. In a view `ctx` is the view's context: the app only reads there, and runs no tool.
   */
  app: (ctx: restate.SessionContext, checkpointer: SqlCheckpointSaver) => App;
  /** The thread. Default `'main'`. */
  thread?: string;
};

/** A view's closure is handed this: the thread's messages, the app, and a config with the thread. */
export type LangGraphView<App extends MessagesApp> = {
  /** The thread's messages, `[]` for a new thread. */
  readonly messages: () => Promise<BaseMessage[]>;
  /** This invocation's app, built on first use. */
  readonly app: App;
  /** The thread, for the app's state reads. */
  readonly config: { configurable: { thread_id: string } };
};

/** What a handler's closure is handed. Everything in it is this invocation's, and ends with the closure. */
export type LangGraph<App extends MessagesApp> = Omit<LangGraphView<App>, 'config'> & {
  /**
   * Asks `message` in the thread and returns the answer's text. The message's id is the request id, so a retry
   * finds it and resumes its run from the last step, or returns its answer: one `ask` per closure, a second is
   * a `TerminalError`. A new message goes in after an error answer to each tool call a cut-off turn left open.
   */
  readonly ask: (message: string) => Promise<string>;
  /**
   * The config of the app's runs, for your own `invoke` or `stream`: the thread, each step stored before the next,
   * model requests and tools kept alive, and stopped by its `signal` on a cancellation.
   */
  readonly config: {
    configurable: { thread_id: string };
    durability: 'sync';
    callbacks: KeepRunAlive[];
    signal: AbortSignal;
  };
};

/** The closure's work, given a handler's or a view's context. */
interface WithLangGraph<App extends MessagesApp> {
  <T>(ctx: restate.SessionContext, work: (langgraph: LangGraph<App>) => T | Promise<T>): Promise<T>;
  <T>(ctx: restate.ViewContext, work: (langgraph: LangGraphView<App>) => T | Promise<T>): Promise<T>;
}

/**
 * A LangGraph app on the key's database, for each invocation's closure:
 *
 *   const teller = withLangGraph({ app: (ctx, checkpointer) => graph(ctx).compile({ checkpointer }) });
 *
 *   chat: (ctx, message: string) => teller(ctx, ({ ask }) => ask(message)),
 *   history: (ctx) => teller(ctx, ({ messages }) => messages()),       // a handler or a view
 *
 * The closure gets `ask`, `messages`, `app` and `config` (see `LangGraph`); a view's gets `messages`, `app` and a
 * config with the thread only. In a handler, an error that a retry would meet again ends the invocation
 * (`terminalOf`), and the keep-alive scopes are released when the closure ends, however it ends.
 */
export function withLangGraph<App extends MessagesApp>(options: LangGraphOptions<App>): WithLangGraph<App> {
  const { app: build, thread = 'main' } = options;
  return async <T>(
    ctx: restate.SessionContext | restate.ViewContext,
    work: (langgraph: LangGraph<App>) => T | Promise<T>,
  ): Promise<T> => {
    const view = !('stoppable' in ctx);
    const kept = view ? undefined : new KeepRunAlive(ctx);
    const configurable = { thread_id: thread };
    const config = kept
      ? { configurable, durability: 'sync' as const, callbacks: [kept], signal: kept.signal }
      : { configurable };
    let ended = false;
    let asked = false;
    let built: App | undefined;
    const live = () => {
      if (ended) throw new Error('withLangGraph: this invocation has ended; use it inside its closure');
    };
    const app = () => {
      live();
      if (built !== undefined) return built;
      const checkpointer = new SqlCheckpointSaver(ctx.db);
      // In a view the app only reads its state: nothing runs, so no tool sees that this is a view's context.
      const made = build(ctx as restate.SessionContext, checkpointer);
      if (made.checkpointer !== checkpointer) {
        throw new restate.TerminalError('withLangGraph: compile the app with the checkpointer `app` is given');
      }
      return (built = made);
    };
    const messages = async () => {
      live();
      return ((await app().getState(config)).values.messages ?? []) as BaseMessage[];
    };
    const langgraph: LangGraph<App> = {
      get app() {
        return app();
      },
      get config() {
        live();
        return config as LangGraph<App>['config'];
      },
      messages,
      ask: async (message) => {
        live();
        if (view) throw new restate.TerminalError("withLangGraph: ask takes a handler's context, not a view's");
        if (asked) throw new restate.TerminalError('withLangGraph: one ask per invocation, keyed by the request id');
        asked = true;
        const state = await app().getState(config);
        const said = (state.values.messages ?? []) as BaseMessage[];
        // The message id is the request id, the same on every attempt: a retry finds the message in the thread.
        const found = said.some((m) => m.id === ctx.request.id);
        // A run of an earlier attempt: done (its answer), or resumed from its last step.
        if (found && state.tasks.length === 0) return said.at(-1)!.text;
        // A new message: the tool calls a cut-off turn left open are answered ahead of it.
        const input = found
          ? null
          : { messages: [...answersToOpenCalls(said), new HumanMessage({ id: ctx.request.id, content: message })] };
        return (await app().invoke(input, config)).messages.at(-1)!.text;
      },
    };
    try {
      return await work(langgraph);
    } catch (error) {
      throw terminalOf(error) ?? error;
    } finally {
      ended = true;
      kept?.releaseAll();
    }
  };
}
