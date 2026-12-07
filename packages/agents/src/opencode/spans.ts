import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/sessions';

const DETAIL_LIMIT = 1000;
const ABORTED = 'aborted';
const SPAN_EVENTS = [
  'session.step.started',
  'session.step.ended',
  'session.step.failed',
  'session.retry.scheduled',
] as const;

interface SpanEvent {
  readonly type: string;
  readonly data?: {
    readonly sessionID?: string;
    readonly assistantMessageID?: string;
    readonly model?: { readonly providerID?: string; readonly id?: string };
    readonly error?: { readonly message?: string };
  };
}

function modelSpanName(model?: { readonly providerID?: string; readonly id?: string }): string {
  const provider = model?.providerID ?? 'unknown';
  return model?.id === undefined ? `model ${provider}` : `model ${provider}/${model.id}`;
}

function isCancelled(signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted && signal.reason instanceof restate.CancelledError);
}

/** Observes OpenCode hooks and events to record `model <provider>/<id>` and `tool <name>` spans. */
export class SpanTracker {
  readonly #ctx: restate.SessionContext;
  readonly #signal: AbortSignal | undefined;
  readonly #open = new Map<string, (failure?: string) => void>();
  #onEmpty: (() => void) | undefined;
  #closed = false;

  constructor(ctx: restate.SessionContext, signal?: AbortSignal) {
    this.#ctx = ctx;
    this.#signal = signal;
  }

  #start(key: string, name: string) {
    if (this.#closed || this.#open.has(key)) return;
    const settled = Promise.withResolvers<void>();
    this.#open.set(key, (failure) => (failure === undefined ? settled.resolve() : settled.reject(new Error(failure))));
    this.#ctx.span(name, () => settled.promise).catch(() => undefined);
  }

  #finish(key: string, failure?: string) {
    const settle = this.#open.get(key);
    if (settle === undefined) return;
    this.#open.delete(key);
    if (this.#open.size === 0) {
      const wake = this.#onEmpty;
      this.#onEmpty = undefined;
      wake?.();
    }
    if (failure !== undefined && failure.length > DETAIL_LIMIT) {
      settle(`${failure.slice(0, DETAIL_LIMIT)}…`);
      return;
    }
    settle(failure);
  }

  #finishAll(failure: string) {
    for (const settle of this.#open.values()) settle(failure);
    this.#open.clear();
  }

  #stepKey(step: string | undefined, sessionID?: string): string | undefined {
    if (step !== undefined && this.#open.has(`step ${step}`)) return `step ${step}`;
    if (sessionID !== undefined && this.#open.has(`request ${sessionID}`)) return `request ${sessionID}`;
    return undefined;
  }

  #toolFailure(call: { status: string; error?: { message: string } }): string | undefined {
    if (call.status !== 'error') return undefined;
    if (isCancelled(this.#signal)) return ABORTED;
    return call.error?.message || 'failed';
  }

  #onEvent({ type, data }: SpanEvent) {
    const step = data?.assistantMessageID;
    if (type === 'session.step.started') {
      if (step === undefined) return;
      if (data?.sessionID !== undefined) {
        const pending = this.#open.get(`request ${data.sessionID}`);
        if (pending !== undefined) {
          this.#open.delete(`request ${data.sessionID}`);
          this.#finish(`step ${step}`, 'not ended');
          this.#open.set(`step ${step}`, pending);
          return;
        }
      }
      this.#start(`step ${step}`, modelSpanName(data?.model));
      return;
    }
    const key = this.#stepKey(step, data?.sessionID);
    if (key === undefined) return;
    if (type === 'session.step.ended') {
      this.#finish(key);
      return;
    }
    if (type === 'session.step.failed' || type === 'session.retry.scheduled') {
      const reason = isCancelled(this.#signal) ? ABORTED : data?.error?.message || 'failed';
      this.#finish(key, reason);
    }
  }

  async #setup(opencode: Parameters<Plugin.Plugin['setup']>[0]) {
    const hooks: { dispose: () => Promise<void> }[] = [];
    const register = [
      () =>
        opencode.session.hook('model.request', (made) => {
          if (made.kind === 'primary') this.#start(`request ${made.sessionID}`, modelSpanName(made.model));
        }),
      () => opencode.tool.hook('execute.before', (call) => this.#start(`call ${call.id}`, `tool ${call.tool}`)),
      () => opencode.tool.hook('execute.after', (call) => this.#finish(`call ${call.id}`, this.#toolFailure(call))),
    ];
    try {
      for (const reg of register) hooks.push(await reg());
    } catch (err) {
      for (const h of hooks) await h.dispose().catch(() => {});
      throw err;
    }
    const stop = new AbortController();
    const stream = opencode.event.subscribe({ types: [...SPAN_EVENTS], signal: stop.signal });
    const events = stream[Symbol.asyncIterator]();
    const loop = this.#drain(events);
    return async () => {
      // Allow already-buffered final events (e.g. session.step.ended) to drain before aborting the stream.
      if (this.#open.size > 0 && !isCancelled(this.#signal) && !this.#ctx.request.attemptCompletedSignal.aborted) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            this.#onEmpty = undefined;
            resolve();
          }, 50);
          timer.unref?.();
          this.#onEmpty = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      stop.abort();
      await events.return?.()?.catch(() => {});
      await loop;
      for (const h of hooks) await h.dispose().catch(() => {});
    };
  }

  async #drain(events: AsyncIterator<SpanEvent>) {
    try {
      for (let next = await events.next(); !next.done; next = await events.next()) this.#onEvent(next.value);
    } catch {
      // Host closed or subscription aborted.
    }
  }

  plugin(): Plugin.Plugin {
    return { id: 'restate.spans', setup: (opencode) => this.#setup(opencode) };
  }

  close() {
    this.#closed = true;
    if (isCancelled(this.#signal)) {
      this.#finishAll(ABORTED);
      return;
    }
    if (this.#ctx.request.attemptCompletedSignal.aborted) {
      // Attempt ended: leave spans without an end in this attempt's record.
      this.#open.clear();
      return;
    }
    this.#finishAll('not ended');
  }
}
