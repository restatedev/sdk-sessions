// `spansOf`: each model request and each tool call of an OpenCode turn as a
// span of the invocation (`ctx.span`), from what OpenCode itself gives a plugin:
//
// - a model request is OpenCode's step, from its `model.request` hook, which
//   OpenCode runs as it makes a turn's request and which names the model (its
//   `session.step.started` event comes once the response has begun, and ties
//   the span to its step), to the end of its response: `session.step.streamed`
//   when the step called a tool (OpenCode then runs the calls), else the
//   step's `session.step.ended`, or `session.step.failed`, which OpenCode sends
//   after `session.step.streamed` for a response that failed, or
//   `session.retry.scheduled`, for one OpenCode makes again in the same step:
//   `model
//   <provider>/<model id>`;
// - a tool call is from the tool's `execute.before` hook to its
//   `execute.after` hook: `tool <name>`.
//
// They only observe: nothing runs inside a span, so what a tool does (its
// calls) is beside its span, not under it, and OpenCode runs as without them.
// A step or a call that reports no end (the attempt ended in it, or a
// cancellation interrupted it) ends, failed with "not ended", when `end` is
// called, as the closure ends. From then on nothing opens a span.
import type { Plugin } from '@opencode/plugin';
import type * as restate from '@restatedev/sessions';

/** The longest error a failed step's or call's span carries, in characters (as pi's and LangGraph's). */
const DETAIL = 1000;

/** `text`, bounded. */
const bounded = (text: string) => (text.length > DETAIL ? `${text.slice(0, DETAIL)}…` : text);

/** What `spansOf` reads of OpenCode's events. */
interface Event {
  readonly type: string;
  readonly data?: {
    readonly sessionID?: string;
    readonly assistantMessageID?: string;
    readonly model?: { readonly providerID?: string; readonly id?: string };
    readonly error?: { readonly message?: string };
  };
}

/** The name of a model request's span. */
const modelName = (model: { readonly providerID?: string; readonly id?: string } | undefined) => {
  const { providerID = 'unknown', id } = model ?? {};
  return id === undefined ? `model ${providerID}` : `model ${providerID}/${id}`;
};

/** The spans of the turns `ctx`'s host runs: the plugin that shows them, and `end`, for the closure's end. */
export function spansOf(ctx: restate.SessionContext): { plugin: Plugin.Plugin; end: () => void } {
  const open = new Map<string, (failure?: string) => void>();
  /** The steps that called a tool: their response ended well once streamed. */
  const calling = new Set<string>();
  let ended = false;
  const show = (key: string, name: string) => {
    if (ended || open.has(key)) return;
    const settled = Promise.withResolvers<void>();
    open.set(key, (failure) => (failure === undefined ? settled.resolve() : settled.reject(new Error(failure))));
    ctx.span(name, () => settled.promise).catch(() => undefined);
  };
  const close = (key: string, failure?: string) => {
    open.get(key)?.(failure === undefined ? undefined : bounded(failure));
    open.delete(key);
  };
  /** The span opened at a request of session `sessionID`, now its step's: the step's events end it. */
  const tie = (sessionID: string, step: string) => {
    const settle = open.get(`request ${sessionID}`);
    if (settle === undefined) return false;
    open.delete(`request ${sessionID}`);
    // A step whose earlier request reported no end: it ends here.
    close(`step ${step}`, 'not ended');
    open.set(`step ${step}`, settle);
    return true;
  };
  const plugin: Plugin.Plugin = {
    id: 'restate.spans',
    async setup(opencode) {
      const events = opencode.event.subscribe()[Symbol.asyncIterator]();
      void (async () => {
        try {
          for (let next = await events.next(); !next.done; next = await events.next()) {
            const { type, data } = next.value as Event;
            const step = data?.assistantMessageID;
            if (step === undefined) continue;
            if (type === 'session.step.started') {
              // The request's span, if its hook opened one; otherwise one from here.
              if (data?.sessionID === undefined || !tie(data.sessionID, step))
                show(`step ${step}`, modelName(data?.model));
            } else if (type === 'session.tool.called') {
              calling.add(step);
            } else if (type === 'session.step.streamed') {
              if (calling.delete(step)) close(`step ${step}`);
            } else if (type === 'session.step.ended') {
              calling.delete(step);
              close(`step ${step}`);
            } else if (type === 'session.retry.scheduled') {
              // The request failed, and OpenCode makes it again in the same step.
              calling.delete(step);
              close(`step ${step}`, data?.error?.message ?? 'failed');
            } else if (type === 'session.step.failed') {
              calling.delete(step);
              close(`step ${step}`, data?.error?.message ?? 'failed');
            }
          }
        } catch {
          // The host closed.
        }
      })();
      // A turn's request (not a title's or a summary's): one at a time per session, so keyed by the session until its
      // step is known.
      const request = await opencode.session.hook('model.request', (made) => {
        if (made.kind === 'primary') show(`request ${made.sessionID}`, modelName(made.model));
      });
      const before = await opencode.tool.hook('execute.before', (call) => show(`call ${call.id}`, `tool ${call.tool}`));
      const after = await opencode.tool.hook('execute.after', (call) =>
        close(`call ${call.id}`, call.status === 'error' ? call.error.message || 'failed' : undefined),
      );
      return async () => {
        // Not awaited: the iterator may be waiting for an event that never comes.
        void events.return?.()?.catch(() => undefined);
        await request.dispose();
        await before.dispose();
        await after.dispose();
      };
    },
  };
  const end = () => {
    ended = true;
    for (const settle of open.values()) settle('not ended');
    open.clear();
  };
  return { plugin, end };
}
