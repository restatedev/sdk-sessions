// Test only: a scripted model for OpenCode, an AI SDK language model that
// OpenCode calls like any other (given through a plugin's `language` hook),
// that needs no API key and answers what the test says. `script.reply` gives
// each reply from the request's prompt and tools; a test sets it, and
// replaces it with one that throws where the model must not be asked. A
// reply may take its time (a promise), and gets an abort signal: whatever
// reaches the request as OpenCode 2.4.5 makes it. OpenCode gives `doStream`
// no signal of its own (`abortSignal` is not among its call options), so
// what that is depends on how the response comes (`script.response`):
//
// - `streams` (the default): the response starts at once, as a provider's
//   does when its headers arrive, and the reply streams in it as it comes.
//   OpenCode stops it by cancelling the response, which aborts the reply.
// - `waits`: the request has not started streaming until the reply is
//   ready, as a provider's that is slow to send its headers. `doStream` makes
//   it through the `fetch` OpenCode gives the model (the `language` hook's
//   `options.fetch`), as an AI SDK provider does, and the reply gets that
//   request's signal: OpenCode's own timeouts, and whatever the host's
//   `fetch` adds. The host's base fetch must be `scriptedFetch`, which plays
//   the provider's endpoint.
//
// `script.requests` keeps each request's prompt, title requests apart, in
// `script.titles`.
// `teller` is a reply of the bank's teller, for the integration's tests.
import { randomUUID } from 'node:crypto';
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Message,
  LanguageModelV3StreamPart,
} from '@ai-sdk/provider';
import { Model, Provider, type Plugin } from '@opencode/plugin';

/** A reply of the model: text, and maybe a tool call. */
export interface Reply {
  text?: string;
  call?: { id: string; name: string; input: Record<string, unknown> };
}

/** A request to the model: its prompt, and the names of the tools it offers. */
export interface Request {
  prompt: LanguageModelV3Message[];
  tools: string[];
}

/** The text of a message, and of the tool results in it. */
export const textOf = (message: LanguageModelV3Message): string =>
  typeof message.content === 'string'
    ? message.content
    : message.content
        .map((part) => {
          if (part.type === 'text') return part.text;
          if (part.type !== 'tool-result') return '';
          const { output } = part;
          if (output.type === 'text' || output.type === 'error-text') return output.value;
          return 'value' in output ? JSON.stringify(output.value) : output.type;
        })
        .join('');

const none = undefined;
/** `reply` as a model's stream. */
function stream({ text, call }: Reply): LanguageModelV3StreamPart[] {
  const parts: LanguageModelV3StreamPart[] = [{ type: 'stream-start', warnings: [] }];
  if (text !== undefined) {
    parts.push(
      { type: 'text-start', id: 'text' },
      { type: 'text-delta', id: 'text', delta: text },
      { type: 'text-end', id: 'text' },
    );
  }
  if (call)
    parts.push({ type: 'tool-call', toolCallId: call.id, toolName: call.name, input: JSON.stringify(call.input) });
  const reason = call ? 'tool-calls' : 'stop';
  parts.push({
    type: 'finish',
    finishReason: { unified: reason, raw: reason },
    usage: {
      inputTokens: { total: 0, noCache: none, cacheRead: none, cacheWrite: none },
      outputTokens: { total: 0, text: none, reasoning: none },
    },
  });
  return parts;
}

/**
 * The script: `reply` answers each request but a title's; `requests` keeps them; `response`, how a reply comes.
 * `signals` keeps, for each request but a title's, the abort signal OpenCode gave `doStream` (`abortSignal`).
 * With `ownFetch` set, a request of `waits` is made through it, as by a provider configured with a fetch of its
 * own, instead of the fetch OpenCode gave the model.
 */
export const script = {
  reply: (_request: Request, _signal?: AbortSignal): Reply | Promise<Reply> => {
    throw new Error('the model was asked, and no test expected it');
  },
  requests: [] as Request[],
  /** OpenCode's title requests, which offer no tools. */
  titles: [] as Request[],
  response: 'streams' as 'streams' | 'waits',
  signals: [] as (AbortSignal | undefined)[],
  ownFetch: undefined as typeof globalThis.fetch | undefined,
  /** Text a request of `streams` streams at once, before its reply is there: a reply begun. */
  lead: undefined as string | undefined,
};

/** The requests of `waits` out to the provider's endpoint, by the id in their URL. */
const outstanding = new Map<string, Request>();
let requestIds = 0;
/** Where `waits` sends a request: the provider's endpoint, which `scriptedFetch` plays. */
const ENDPOINT = 'https://scripted.invalid/v1/requests/';

/**
 * The provider's endpoint, as the host's base fetch (`openOpenCode`'s
 * `fetch`): a request of `waits` is answered with its reply's parts once
 * `script.reply` gives them, or fails with its signal's reason as the
 * signal aborts, as a fetch does. Anything else is no request of the model.
 */
export const scriptedFetch = async (
  input: globalThis.Request | string | URL,
  init?: RequestInit,
): Promise<Response> => {
  const url = String(input instanceof globalThis.Request ? input.url : input);
  const request = url.startsWith(ENDPOINT) ? outstanding.get(url.slice(ENDPOINT.length)) : undefined;
  if (request === undefined) throw new Error(`no request of the scripted model: ${url}`);
  const signal = init?.signal ?? undefined;
  signal?.throwIfAborted();
  return new Response(JSON.stringify(stream(await script.reply(request, signal))));
};

/** The scripted model, whose requests of `waits` go through `fetch`: the one OpenCode built for it. */
const modelWith = (fetch: typeof globalThis.fetch | undefined) =>
  ({
    specificationVersion: 'v3',
    provider: 'scripted',
    modelId: 'scripted',
    supportedUrls: {},
    doGenerate: () => Promise.reject(new Error('the scripted model only streams')),
    doStream: async (options: LanguageModelV3CallOptions) => {
      const request = { prompt: options.prompt, tools: (options.tools ?? []).map((tool) => tool.name) };
      // OpenCode also asks for a session title, offering no tools.
      const title = request.tools.length === 0;
      if (!title) {
        script.requests.push(request);
        script.signals.push(options.abortSignal);
      } else script.titles.push(request);
      if (!title && script.response === 'waits') return waiting(request, options, script.ownFetch ?? fetch);
      return streaming(request, options, title);
    },
  }) satisfies LanguageModelV3;

/** A request of `waits`: made through `fetch`, and answered once its whole reply is there. */
async function waiting(
  request: Request,
  options: LanguageModelV3CallOptions,
  fetch: typeof globalThis.fetch | undefined,
): Promise<{ stream: ReadableStream<LanguageModelV3StreamPart> }> {
  if (fetch === undefined) throw new Error('OpenCode gave the model no fetch');
  const id = String(requestIds++);
  outstanding.set(id, request);
  try {
    const response = await fetch(`${ENDPOINT}${id}`, {
      method: 'POST',
      body: JSON.stringify({ prompt: options.prompt }),
      headers: { 'content-type': 'application/json' },
      signal: options.abortSignal,
    });
    const parts = (await response.json()) as LanguageModelV3StreamPart[];
    return {
      stream: new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      }),
    };
  } finally {
    outstanding.delete(id);
  }
}

/** A request of `streams` (and a title's): its response starts at once, and the reply streams in it. */
function streaming(
  request: Request,
  options: LanguageModelV3CallOptions,
  title: boolean,
): { stream: ReadableStream<LanguageModelV3StreamPart> } {
  // Cancelling the response (OpenCode's interrupt does) aborts the reply.
  const cancelled = new AbortController();
  const signal = options.abortSignal ? AbortSignal.any([options.abortSignal, cancelled.signal]) : cancelled.signal;
  return {
    stream: new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) {
        const lead = title ? undefined : script.lead;
        if (lead !== undefined) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          controller.enqueue({ type: 'text-start', id: 'lead' });
          controller.enqueue({ type: 'text-delta', id: 'lead', delta: lead });
        }
        void (async () => {
          try {
            const parts = stream(title ? { text: 'Title' } : await script.reply(request, signal));
            if (lead !== undefined) parts.splice(0, 1, { type: 'text-end', id: 'lead' });
            for (const part of parts) controller.enqueue(part);
            controller.close();
          } catch (error) {
            // A response cancelled meanwhile is nobody's any more.
            if (!cancelled.signal.aborted) controller.error(error);
          }
        })();
      },
      cancel(reason) {
        cancelled.abort(reason);
      },
    }),
  };
}

const providerID = Provider.ID.make('scripted');
// OpenCode makes an AI SDK model in two steps: it loads the provider's
// package, then makes the model, which a plugin's `language` hook may replace.
// It installs a package with npm (not in the workerd profile, since 2.1)
// unless it is a file: ./opencode-carrier.js, whose models the hook replaces.
const CARRIER = `aisdk:${new URL('./opencode-carrier.js', import.meta.url).href}`;

/** The model's name, as a session's model. */
export const MODEL = { providerID: 'scripted', id: 'scripted' };

/** An OpenCode plugin: a `scripted` provider, whose one model is the script. */
export const scriptedPlugin: Plugin.Plugin = {
  id: 'test.scripted',
  async setup(ctx) {
    const provider = await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          id: providerID,
          name: 'Scripted',
          activation: 'enabled',
          package: CARRIER,
          settings: { baseURL: 'https://scripted.invalid/v1', apiKey: 'scripted' },
        },
        models: [
          {
            ...Model.Info.default(providerID, Model.ID.make('scripted')),
            package: CARRIER,
            limit: { context: 128_000, output: 8_192 },
          },
        ],
      });
    });
    const hook = await ctx.aisdk.hook(
      'language',
      (event) => {
        // The fetch OpenCode built for the model's requests, as a provider's SDK is given it.
        event.language = modelWith((event.options as { fetch?: typeof globalThis.fetch }).fetch);
      },
      { providerID },
    );
    return async () => {
      await hook.dispose();
      await provider.dispose();
    };
  },
};

/** How OpenCode asks the model to go on with a turn a restart interrupted. */
export const CONTINUE = /^The server restarted while you were working/;
/** A tool result of a call a restart interrupted. */
const INTERRUPTED = /Tool execution interrupted/;

/**
 * The teller's reply to the conversation `prompt`: it
 * transfers and audits on request, and reports the tool's result. When
 * OpenCode resumes a turn that a crash interrupted, it retries an
 * interrupted transfer with `retryOf` naming the prompt's first transfer (so
 * the money moves once), and reports a result that came before the crash.
 */
export function teller({ prompt }: Request): Reply {
  const last = prompt.at(-1)!;
  if (last.role === 'tool') return { text: `Done: ${textOf(last)}` };
  // Asked who it is, it repeats its system prompt.
  if (textOf(last).endsWith('Who are you?')) {
    return { text: prompt.flatMap((m) => (m.role === 'system' ? [m.content] : [])).join('\n') };
  }
  // A fresh tool call id, unique like a model's: a step run again calls its tools with new ids.
  const id = `call_${randomUUID()}`;
  let text = textOf(last);
  let retryOf: string | undefined;
  if (CONTINUE.test(text)) {
    // The interrupted prompt, and the last tool result since.
    const at = prompt.findLastIndex((m) => m.role === 'user' && !CONTINUE.test(textOf(m)));
    const result = prompt.slice(at).findLast((m) => m.role === 'tool');
    const part = result?.role === 'tool' ? result.content.findLast((c) => c.type === 'tool-result') : undefined;
    if (result && part && INTERRUPTED.test(textOf(result))) {
      const call = prompt
        .flatMap((m) => (m.role === 'assistant' ? m.content : []))
        .findLast((c) => c.type === 'tool-call' && c.toolCallId === part.toolCallId);
      if (call?.type !== 'tool-call') throw new Error(`no tool call ${part.toolCallId}`);
      const input = { ...(call.input as Record<string, unknown>) };
      // The prompt's first transfer: the one every retry of it retries.
      const first = prompt
        .slice(at)
        .flatMap((m) => (m.role === 'assistant' ? m.content : []))
        .find((c) => c.type === 'tool-call' && c.toolName === 'transfer');
      const original = first?.type === 'tool-call' ? first.toolCallId : call.toolCallId;
      if (call.toolName !== 'transfer' || 'amount' in input) {
        if (call.toolName === 'transfer') input.retryOf ??= original;
        return { call: { id, name: call.toolName, input } };
      }
      // OpenCode stores a tool call when its input starts, and its whole input once the call runs: a crash
      // between them leaves a call that may have run. The prompt is answered again, as a retry of it.
      retryOf = original;
    } else if (result) {
      return { text: `Done: ${textOf(result)}` };
    }
    text = textOf(prompt[at]!);
  }
  const move = /move (\d+) from (\d+) to (\d+)/i.exec(text);
  if (move) {
    const [amount, from, to] = move.slice(1).map(Number);
    return { text: 'On it.', call: { id, name: 'transfer', input: { from, to, amount, ...(retryOf && { retryOf }) } } };
  }
  if (/audit/i.test(text)) return { call: { id, name: 'audit', input: {} } };
  return { text: 'Ask me to "move 5 from 1 to 2", or to "audit" the books.' };
}
