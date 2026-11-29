// Serves one invocation of a session object handler on the explicit recovery
// VM (driver.ts), instead of the journaled SDK context, which replays and
// allows one await at a time. It takes a `Stream`, so a test can drive it with
// wire bytes and endpoint.ts can pass an HTTP/2 request.
import * as restate from '@restatedev/restate-sdk';
import { millisOrDurationToMillis, type Duration, type Serde } from '@restatedev/restate-sdk-core';
import { AttemptDriver, AttemptFailed, AttemptShutDown, quiet } from './driver.ts';
import type { AttemptHost } from './host.ts';
import { handlerEntry, invoke } from './object.ts';
import { Vm, type VmHeader } from './vm.ts';

/** The lowest service protocol version the VM accepts. */
export const MIN_PROTOCOL = 7;

/** One invocation on the wire. */
export interface Stream {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  /** Read only by the input pump. */
  readonly body: AsyncIterable<Uint8Array>;
  writeHead(status: number, headers: Record<string, string>): void;
  write(chunk: Uint8Array): void;
  close(): void;
}

/**
 * Whether the invocation uses a protocol the VM accepts (V7 or later). An
 * older Restate cannot run a session object at all: endpoint.ts answers 415.
 */
export function servedHere(headers: Readonly<Record<string, string | string[] | undefined>>): boolean {
  const type = headers['content-type'];
  const match = /application\/vnd\.restate\.invocation\.v(\d+)/.exec((Array.isArray(type) ? type[0] : type) ?? '');
  return match !== null && Number(match[1]) >= MIN_PROTOCOL;
}

function vmHeaders(headers: Readonly<Record<string, string | string[] | undefined>>): VmHeader[] {
  return Object.entries(headers).flatMap(([key, value]) =>
    value === undefined ? [] : [{ key, value: Array.isArray(value) ? (value[0] ?? '') : value }],
  );
}

/**
 * Run one attempt of handler `name` over `stream`, and end the response.
 * `bidirectional` is false on a request/response transport, where no response
 * could reach the handler: the VM then fails the invocation, which pauses it.
 */
export async function serveSession(
  definition: { name: string },
  name: string,
  stream: Stream,
  { bidirectional = true } = {},
): Promise<void> {
  const entry = handlerEntry(definition, name);
  if (entry === undefined) throw new Error(`${definition.name}/${name} is no handler or view of a session object`);

  const vm = new Vm(vmHeaders(stream.headers), bidirectional);
  const head = vm.getResponseHead();
  stream.writeHead(head.statusCode, Object.fromEntries(head.headers.map(({ key, value }) => [key, value])));

  const driver = new AttemptDriver(vm, (chunk) => stream.write(chunk), {
    service: definition.name,
    handler: name,
    shared: entry.view,
    explicitCancellation: entry.explicit,
  });
  // The database store acts on the VM from the runtime thread; this is how it asks for a tick.
  vm.setScheduler(() => driver.scheduleTick());

  // The response ends one turn after the attempt ends (after the last tick),
  // or when the handler and the pump are done, whichever comes first. Restate
  // starts the next attempt only then. A handler shut down during work outside
  // a keep-alive scope runs on until that work is done, its actions throwing.
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    stream.close();
  };
  driver.completed.addEventListener('abort', () => setTimeout(close, 0), { once: true });

  const { ready, pumped } = pump(driver, stream.body);
  try {
    await ready;
    if (driver.over !== undefined || !driver.isReadyToExecute()) return;
    const input = deserialized(entry.inputSerde, driver.body);
    const request = driver.request(new Map(Object.entries(stream.headers)));
    const output = await invoke(definition, name, hostOf(driver, request, vm), input);
    // Cancellations of calls must go out before the attempt ends, or never.
    await driver.cancellingCalls;
    driver.endSuccess(entry.outputSerde.serialize(output));
  } catch (error) {
    await driver.cancellingCalls;
    // `withAttempt` (object.ts) already decided whether this is a cancellation. An ended attempt sends nothing.
    endWith(driver, error, entry.asTerminalError);
  } finally {
    await pumped;
    await new Promise((resolve) => setTimeout(resolve, 0));
    close();
  }
}

/** The input pump (see driver.ts). `ready` resolves once the VM can execute, or when the body ends. */
function pump(driver: AttemptDriver, body: AsyncIterable<Uint8Array>): { ready: Promise<void>; pumped: Promise<void> } {
  const ready = Promise.withResolvers<void>();
  const pumped = (async () => {
    try {
      for await (const chunk of body) {
        driver.notifyInput(chunk);
        if (driver.isReadyToExecute()) ready.resolve();
      }
    } catch {
      // The peer went away; the end of the body says the same.
    } finally {
      driver.notifyInputClosed();
      ready.resolve();
    }
  })();
  return { ready: ready.promise, pumped };
}

/**
 * The handler input. Input that cannot be read now cannot be read on a retry
 * either, so it ends the invocation with a terminal error, as the SDK does.
 */
function deserialized(serde: Serde<unknown>, body: Uint8Array): unknown {
  try {
    return serde.deserialize(body);
  } catch (error) {
    throw new restate.TerminalError(`failed to deserialize the input: ${(error as Error).message}`, { errorCode: 400 });
  }
}

/** End the attempt the way `error` says to. */
function endWith(driver: AttemptDriver, error: unknown, asTerminalError?: (error: unknown) => Error | undefined): void {
  if (error instanceof AttemptShutDown) return; // the attempt is over; nothing more is sent
  // The `asTerminalError` handler option, applied as the SDK does.
  if (asTerminalError !== undefined && !(error instanceof restate.TerminalError)) {
    const terminal = asTerminalError(error);
    if (terminal !== undefined) {
      driver.endFailure(
        terminal instanceof restate.TerminalError ? terminal : new restate.TerminalError(terminal.message),
      );
      return;
    }
  }
  if (error instanceof restate.TerminalError) {
    driver.endFailure(error);
    return;
  }
  if (error instanceof AttemptFailed) return; // the VM wrote why
  const { retryAfter } = error as { retryAfter?: number | Duration };
  const thrown = error instanceof Error ? error : new Error(String(error));
  // The VM takes a whole number of milliseconds.
  driver.fail(
    thrown.message,
    thrown.stack,
    retryAfter === undefined ? undefined : Math.round(millisOrDurationToMillis(retryAfter)),
  );
}

/** The attempt over `driver`, as a session object handler sees it (object.ts). */
function hostOf(driver: AttemptDriver, request: restate.Request, vm: Vm): AttemptHost {
  return {
    key: driver.key,
    request,
    stop: driver.stop,
    // The addon reads and writes the object state on the VM (see `openOnVm`).
    vm,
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
    send: (send) =>
      driver.send({
        service: send.service,
        handler: send.method,
        key: send.key,
        input: (send.inputSerde ?? restate.serde.json).serialize(send.parameter),
        // The VM takes milliseconds.
        delay: send.delay === undefined ? undefined : millisOrDurationToMillis(send.delay),
        idempotencyKey: send.idempotencyKey,
        headers: Object.entries(send.headers ?? {}).map(([key, value]) => ({ key, value })),
      }),
    cancel: (invocationId) => driver.cancel(invocationId),
  };
}
