// Serving one attempt of a session object's handler on the explicit recovery
// protocol (`driver.ts`), rather than through the SDK's journaled context.
//
// The core takes a stream — the request's headers and body, and where to write
// the response — so that a test can drive it with wire bytes and `endpoint.ts`
// can hand it an HTTP/2 one. It is reached only for a session object's
// handler; everything else a deployment serves stays the SDK's.
import * as restate from '@restatedev/restate-sdk';
import { millisOrDurationToMillis, type Duration } from '@restatedev/restate-sdk-core';
import { AttemptDriver, AttemptFailed, AttemptShutDown, quiet } from './driver.ts';
import type { AttemptHost } from './host.ts';
import { type Invocation, type Log, silent } from './log.ts';
import { handlerEntry, invoke, type SessionRequest } from './object.ts';
import { refusedStatus, Vm, type VmHeader } from './vm.ts';

/** The content type of the explicit recovery protocol's invocations, version 1. */
export const CONTENT_TYPE = 'application/vnd.restate.invocation.explicitrecovery.v1';

/**
 * How long the response waits, after the attempt's last message, for Restate
 * to close the request: Restate closes first, then the attempt (D35). One
 * that never does is closed anyway.
 */
export const CLOSE_TIMEOUT_MS = 30_000;

/** One invocation on the wire: what the core reads, and where it writes. */
export interface Stream {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  /** The request body, which only the input pump reads. */
  readonly body: AsyncIterable<Uint8Array>;
  writeHead(status: number, headers: Record<string, string>): void;
  write(chunk: Uint8Array): void;
  /** The response body ends. */
  close(): void;
}

/** `headers` as the VM takes them. */
function vmHeaders(headers: Readonly<Record<string, string | string[] | undefined>>): VmHeader[] {
  return Object.entries(headers).flatMap(([key, value]) =>
    value === undefined ? [] : Array.isArray(value) ? value.map((v) => ({ key, value: v })) : [{ key, value }],
  );
}

/**
 * The line for an attempt Restate ended with nothing keeping it alive
 * (`AttemptDriver.endedUnkept`): Restate runs the handler again at once, and
 * would do so without end.
 */
export const UNKEPT =
  "Restate ended the attempt after hearing nothing from it for its inactivity timeout, and runs the handler again from its first line: nothing kept the attempt alive. Work of the handler's own (a timer, a fetch) keeps it alive in ctx.working or ctx.stoppable; a wait on Restate inside them goes in ctx.suspendable";

/** The attempts this process is serving, with what closes each one's response: a SIGTERM ends them (`goAway`). */
const live = new Map<AttemptDriver, () => void>();

/**
 * The process is going away: end every attempt it serves with an unasked
 * `ShutdownMessage` and close its response at once; Restate starts each
 * again, elsewhere. Returns how many there were.
 */
export function goAway(): number {
  const attempts = [...live];
  for (const [driver, close] of attempts) {
    try {
      driver.goAway();
    } catch {}
    try {
      close();
    } catch {}
  }
  return attempts.length;
}

/**
 * Run one attempt of `definition`'s handler `name` over `stream`, and end its
 * response. A request of another protocol family or version is answered with
 * the status the VM refuses it with (415), and nothing runs. `log` gets a
 * line for that refusal, for an attempt that fails and is retried, and for
 * one the VM failed (a protocol failure): the error's message, never the
 * input or a header. A function that settles after its attempt ended (a
 * suspension) gets none, whatever it throws. A handler's attempt that Restate
 * ended with nothing keeping it alive, and that waited on nothing of
 * Restate's, gets one warning ({@link UNKEPT}) as it ends.
 */
export async function serveSession(
  definition: { name: string },
  name: string,
  stream: Stream,
  defaults: restate.DefaultServiceOptions = {},
  log: Log = silent,
): Promise<void> {
  const entry = handlerEntry(definition, name, defaults);
  if (entry === undefined) throw new Error(`${definition.name}/${name} is no handler or view of a session object`);

  let vm: Vm;
  try {
    vm = new Vm(vmHeaders(stream.headers));
  } catch (error) {
    const status = refusedStatus(error);
    // Its text may quote a header: the caller logs what it throws.
    if (status === undefined) throw new Error('the VM could not start the invocation', { cause: error });
    log(
      'warn',
      `${definition.name}/${name}: answered ${status}: the request is not on the explicit recovery protocol, version 1`,
    );
    // Not a 500: Restate offers the next lower version of its range on a 415.
    stream.writeHead(status, {});
    stream.close();
    return;
  }
  const head = vm.getResponseHead();
  stream.writeHead(head.statusCode, Object.fromEntries(head.headers.map(({ key, value }) => [key, value])));

  const driver = new AttemptDriver(vm, (chunk) => stream.write(chunk), {
    service: definition.name,
    handler: name,
    explicitCancellation: entry.explicit,
    inactivityTimeoutMs: entry.inactivityTimeoutMs,
  });
  // The database's store acts on the VM from the runtime's thread, in the
  // addon; this is how it asks for the tick that writes what it sent.
  vm.setScheduler(() => driver.scheduleTick());

  // The response closes once the attempt's last message is written and the
  // runtime closed its side (it closes first), or when the process goes
  // away: not when the handler returns. A handler that Restate shut down at
  // work of its own (outside `ctx.working`) runs on until that work is done,
  // its actions throwing.
  let closed = false;
  const whenClosed = Promise.withResolvers<void>();
  const close = () => {
    if (closed) return;
    closed = true;
    live.delete(driver);
    try {
      stream.close();
    } catch {}
    whenClosed.resolve();
  };
  live.set(driver, close);
  driver.whenClosable(close);

  // The input pump: the only reader of the request body. It runs until the
  // body ends, beside the handler.
  const ready = Promise.withResolvers<void>();
  ready.promise.catch(() => {});
  // The body ended, rather than broke off (a reset of the stream).
  let bodyEnded = false;
  const pump = (async () => {
    try {
      for await (const chunk of stream.body) {
        driver.notifyInput(chunk);
        if (driver.isReadyToExecute()) ready.resolve();
      }
      bodyEnded = true;
    } catch {
      // The peer went away; the end of the body says the same.
    } finally {
      driver.notifyInputClosed();
      // Ready or not, nothing more is coming.
      ready.resolve();
    }
  })();

  let invocation: Invocation | undefined;
  try {
    await ready.promise;
    if (driver.over !== undefined || !driver.isReadyToExecute()) return;
    // Input this handler cannot read will not read on the next attempt
    // either: a terminal failure ends the invocation, where a retryable one
    // would have Restate send the same bytes forever. The SDK's own handler
    // does the same for input its journal codec cannot decode.
    const request = driver.request(new Map(Object.entries(stream.headers)));
    invocation = { id: request.id, service: definition.name, handler: name };
    if (!entry.view) {
      const restarted = invocation;
      // As the attempt ends, which may be long before the function settles. A view has no scope to keep it alive.
      request.attemptCompletedSignal.addEventListener(
        'abort',
        () => {
          if (bodyEnded && driver.endedUnkept) log('warn', UNKEPT, restarted);
        },
        { once: true },
      );
    }
    let output: Uint8Array | undefined;
    // The hooks' handler interceptors wrap all of it, as the SDK's do.
    await intercepted(
      entry.hooks,
      request,
    )(async () => {
      let input: unknown;
      try {
        input = entry.inputSerde.deserialize(driver.body);
      } catch (error) {
        throw new restate.TerminalError(`failed to deserialize the input: ${(error as Error).message}`, {
          errorCode: 400,
        });
      }
      output = entry.outputSerde.serialize(await invoke(definition, name, hostOf(driver, request, vm), input, entry));
    });
    // A cancellation that arrived while the handler ran is still cancelling
    // its calls: they go out before the attempt ends, or not at all.
    await driver.cancellingCalls;
    driver.endSuccess(output === undefined ? entry.outputSerde.serialize(undefined) : output);
  } catch (error) {
    await driver.cancellingCalls;
    endWith(driver, error, entry.asTerminalError, (message) => log('warn', message, invocation));
  } finally {
    if (driver.over instanceof AttemptFailed) log('warn', `the attempt failed: ${driver.over.message}`, invocation);
    // The attempt's last words are buffered: a turn lets the tick write them,
    // and the response closes once Restate closed the request too.
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!closed) {
      const timeout = setTimeout(close, CLOSE_TIMEOUT_MS);
      timeout.unref?.();
      await Promise.race([pump, whenClosed.promise]);
      if (!closed) {
        // The end of the input reached the VM: the tick that follows closes.
        await new Promise((resolve) => setTimeout(resolve, 0));
        driver.scheduleTick();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      // Restate closed the request, and the VM has no last message to write:
      // it was shut down before it started, say. Nothing more will come.
      if (!closed && driver.over !== undefined) close();
      clearTimeout(timeout);
    }
    driver.dispose();
    close();
  }
}

/** What the SDK's hook context carries for its own instrumentation: whether the invocation is past replay. */
const IS_PROCESSING = Symbol.for('@restatedev/restate-sdk/hooks.isProcessing');

/**
 * Run an attempt inside the `handler` interceptors of `hooks`, the first
 * outermost, as the SDK does (`startUserHandler`, `composeInterceptors`):
 * each provider is called once per attempt with the request. An interceptor
 * and its `next()` reject with what ended the attempt once it ends (a
 * shutdown, say), so that none waits on a function that may never return,
 * as the SDK's `raceWithAttemptEnd` does. A session object's context has no
 * `ctx.run`, so a `run` interceptor is never called, and an attempt is never
 * a replay.
 */
function intercepted(
  hooks: readonly restate.HooksProvider[],
  request: SessionRequest,
): (run: () => Promise<void>) => Promise<void> {
  const interceptors = hooks.flatMap((provider) => {
    const context = { request };
    Object.defineProperty(context, IS_PROCESSING, { value: () => true, enumerable: false });
    const handler = provider(context).interceptor?.handler;
    return handler === undefined ? [] : [handler];
  });
  if (interceptors.length === 0) return (run) => run();
  const signal = request.attemptCompletedSignal;
  const ended = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  ended.catch(() => {});
  const racing = (promise: Promise<void>) => Promise.race([promise, ended]);
  return (run) =>
    interceptors.reduceRight<() => Promise<void>>(
      (next, interceptor) => () => racing(interceptor(() => racing(next()))),
      run,
    )();
}

/**
 * End the attempt the way `error` says to. The `asTerminalError` option
 * applies as the SDK applies it (`ensureError`, `notifyError`): what it
 * returns takes the error's place, and ends the invocation if it is a
 * `TerminalError`; anything else fails the attempt, and Restate retries it.
 */
function endWith(
  driver: AttemptDriver,
  error: unknown,
  asTerminalError: ((error: unknown) => restate.TerminalError | undefined) | undefined,
  retried: (message: string) => void,
): void {
  if (error instanceof AttemptShutDown) return; // the attempt is over; nothing more is sent
  if (error instanceof AttemptFailed) return; // the VM wrote why
  // The attempt ended before the function did (a suspension, say): whatever it threw writes nothing, and nothing
  // retries it, so it is no failure to report.
  if (driver.over !== undefined) return;
  let mapped: unknown;
  if (error instanceof restate.TerminalError) {
    mapped = error;
  } else {
    try {
      mapped = asTerminalError?.(error) || error;
    } catch (mapperError) {
      mapped = mapperError;
    }
  }
  if (mapped instanceof restate.TerminalError) {
    driver.endFailure(mapped);
    return;
  }
  const retryAfter =
    mapped !== null && typeof mapped === 'object'
      ? (mapped as { retryAfter?: number | Duration }).retryAfter
      : undefined;
  const thrown = mapped instanceof Error ? mapped : new Error(String(mapped));
  // The VM takes a whole number of milliseconds.
  let delay: number | undefined;
  if (retryAfter !== undefined) {
    try {
      const ms = millisOrDurationToMillis(retryAfter);
      if (Number.isFinite(ms)) delay = Math.max(0, Math.round(ms));
    } catch {
      // Invalid retryAfter: let Restate use its default retry schedule.
    }
  }
  retried(
    `the handler failed, and Restate retries it${delay === undefined ? '' : ` in ${delay} ms`}: ${thrown.name}: ${thrown.message}`,
  );
  driver.fail(thrown.message, thrown.stack, delay);
}

/** The attempt over `driver`, as a session object handler sees it (object.ts). */
function hostOf(driver: AttemptDriver, request: SessionRequest, vm: Vm): AttemptHost {
  return {
    key: driver.key,
    request,
    stop: driver.stop,
    // The addon reads and writes the object state on the VM (see `openOnVm`).
    vm,
    driver,
    call: (call) => {
      const { result, invocationId } = driver.call({
        service: call.service,
        handler: call.method,
        key: call.key,
        input: (call.inputSerde ?? restate.serde.json).serialize(call.parameter),
        idempotencyKey: call.idempotencyKey,
        headers: Object.entries(call.headers ?? {}).map(([key, value]) => ({ key, value })),
      });
      // Marked handled: a handler need not await a call (a lost race), and it
      // rejects at the end of every attempt, even a successful one.
      const answered = quiet(
        result.then((value) => (call.outputSerde ?? restate.serde.json).deserialize(value ?? new Uint8Array())),
      );
      return Object.assign(answered, { invocationId });
    },
    send: (send) => {
      let delay: number | undefined;
      if (send.delay !== undefined) {
        const ms = millisOrDurationToMillis(send.delay);
        if (!Number.isFinite(ms) || ms < 0) {
          throw new restate.TerminalError(`send delay must be a non-negative finite duration, not ${String(ms)}`, {
            errorCode: 400,
          });
        }
        delay = Math.round(ms);
      }
      driver.send({
        service: send.service,
        handler: send.method,
        key: send.key,
        input: (send.inputSerde ?? restate.serde.json).serialize(send.parameter),
        // The VM takes milliseconds.
        delay,
        idempotencyKey: send.idempotencyKey,
        headers: Object.entries(send.headers ?? {}).map(([key, value]) => ({ key, value })),
      });
    },
    cancel: (invocationId) => driver.cancel(invocationId),
  };
}
