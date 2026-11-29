// `KeepRunAlive`: LangChain callbacks that keep a `ctx.stoppable` scope open
// from a chat model's or a tool's start to its end or error, wherever the graph
// runs them: its nodes, a `ToolNode`, `createAgent`, or `tool.invoke(args)` in
// a node, which picks up the node's callbacks from LangChain's async context.
//
// LangChain runs callbacks in a separate async context, so a `ctx.suspendable`
// in a tool cannot find the tool's scope by async context: the scope is found
// by run id instead (`locateScopes`, below). A callback cannot give the request
// or the tool a signal either: LangChain passes them the `signal` of the run's
// config. So the handler has its own `signal` to put in that config.
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons';
import type * as restate from '@restatedev/sessions';
import { locateScopes, openScope, type Scope } from '@restatedev/sessions/internal';

interface RunCallbacks {
  getParentRunId?(): string | undefined;
  handlers?: unknown[];
}

/**
 * A callback handler that keeps the attempt of `ctx` alive while a model
 * request of the run is open or a tool of the run runs. A tool function called
 * directly, outside LangChain's runnables, reports nothing and is not kept alive.
 */
export class KeepRunAlive extends BaseCallbackHandler {
  name = 'restate-keep-run-alive';
  // LangChain awaits the start callback before it sends the request or runs the tool, so the scope is open by then.
  override awaitHandlers = true;
  readonly #ctx: restate.SessionContext;
  readonly #open = new Map<string, Scope>();
  readonly #stop = new AbortController();

  constructor(ctx: restate.SessionContext) {
    super();
    this.#ctx = ctx;
  }

  /**
   * The run's stop signal, for `signal` in the run's config. It aborts on a
   * cancellation or at the attempt's end while a model request is open or a
   * tool runs (or when the next one starts). LangGraph then ends the step as
   * aborted. A tool made with LangChain's `tool` sees it in its config.
   */
  get signal(): AbortSignal {
    return this.#stop.signal;
  }

  #begin(runId: string) {
    if (this.#open.has(runId)) return;
    const scope = openScope(this.#ctx);
    this.#open.set(runId, scope);
    const stop = () => this.#stop.abort(scope.signal.reason);
    if (scope.signal.aborted) stop();
    else scope.signal.addEventListener('abort', stop, { once: true });
  }

  #end(runId: string) {
    this.#open.get(runId)?.release();
    this.#open.delete(runId);
  }

  override handleChatModelStart(_llm: unknown, _messages: unknown, runId: string) {
    this.#begin(runId);
  }

  override handleLLMStart(_llm: unknown, _prompts: unknown, runId: string) {
    this.#begin(runId);
  }

  override handleLLMEnd(_output: unknown, runId: string) {
    this.#end(runId);
  }

  override handleLLMError(_error: unknown, runId: string) {
    this.#end(runId);
  }

  override handleToolStart(_tool: unknown, _input: string, runId: string) {
    this.#begin(runId);
  }

  override handleToolEnd(_output: unknown, runId: string) {
    this.#end(runId);
  }

  override handleToolError(_error: unknown, runId: string) {
    this.#end(runId);
  }

  /** Call once the run has ended: a run cut off by a stop, or an abandoned stream, reports no end. */
  releaseAll() {
    for (const scope of this.#open.values()) scope.release();
    this.#open.clear();
  }

  static {
    // A tool made with LangChain's `tool` runs its function with the tool run's callbacks, whose parent run id is
    // the run the start callback got. A function run another way (a subclass's own `_call`), or a `suspendable`
    // inside a run the tool starts, finds no scope: nothing is paused, and the tool stays alive throughout.
    locateScopes(() => {
      const callbacks = AsyncLocalStorageProviderSingleton.getRunnableConfig()?.callbacks as RunCallbacks | undefined;
      const runId = callbacks?.getParentRunId?.();
      if (runId === undefined) return undefined;
      for (const handler of callbacks?.handlers ?? []) {
        if (handler instanceof KeepRunAlive) {
          const scope = handler.#open.get(runId);
          if (scope !== undefined) return scope;
        }
      }
      return undefined;
    });
  }
}
