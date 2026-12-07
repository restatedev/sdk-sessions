// Regression tests for verified review fixes in @restatedev/sessions.
import { EventEmitter } from 'node:events';
import * as restate from '@restatedev/sessions';
import { openOnVm } from '../src/database.ts';
import { AttemptDriver, AttemptShutDown } from '../src/driver.ts';
import { CONTENT_TYPE, goAway, serveSession, type Stream } from '../src/handler.ts';
import { apply, Schema } from '../src/schema.ts';
import { Vm, type VmHeader } from '../src/vm.ts';
import { describe, expect, it } from 'vitest';
import { open } from '../src/database.ts';
import { memoryStore, sqlAttempt } from './support.ts';

/** `n` as a protobuf varint. */
const varint = (n: number): number[] => {
  const out: number[] = [];
  for (; n > 0x7f; n >>>= 7) out.push((n & 0x7f) | 0x80);
  out.push(n);
  return out;
};
const bytesField = (no: number, value: Uint8Array | number[]) => [
  ...varint((no << 3) | 2),
  ...varint(value.length),
  ...value,
];
const uintField = (no: number, value: number) => [...varint(no << 3), ...varint(value)];

function frame(type: number, body: number[]): Uint8Array {
  const out = Buffer.alloc(8 + body.length);
  out.writeUInt16BE(type, 0);
  out.writeUInt32BE(body.length, 4);
  out.set(body, 8);
  return out;
}

const utf8 = (text: string) => [...Buffer.from(text)];
const START = frame(0x0000, [
  ...bytesField(
    1,
    Array.from({ length: 16 }, (_, i) => i + 1),
  ),
  ...bytesField(2, utf8('inv_1aZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ')),
  ...bytesField(3, utf8('k')),
  ...bytesField(5, bytesField(1, utf8('{}'))),
  ...uintField(16, 1),
  ...uintField(17, 1),
]);

/** Decode all wire frames written by the VM into `[type, body]` pairs. */
function decodeFrames(chunks: Uint8Array[]): { type: number; body: Buffer }[] {
  const all = Buffer.concat(chunks);
  const frames: { type: number; body: Buffer }[] = [];
  let offset = 0;
  while (offset + 8 <= all.length) {
    const type = all.readUInt16BE(offset);
    const length = all.readUInt32BE(offset + 4);
    frames.push({ type, body: all.subarray(offset + 8, offset + 8 + length) });
    offset += 8 + length;
  }
  return frames;
}

/** Run `serveSession` over a mock wire stream that closes the request once the VM writes a terminal/error/shutdown frame. */
async function runWire(
  definition: { name: string },
  handlerName: string,
  headers: Record<string, string | string[] | undefined> = { 'content-type': CONTENT_TYPE },
): Promise<{ status: number; frames: { type: number; body: Buffer }[]; logs: string[] }> {
  const chunks: Uint8Array[] = [];
  const logs: string[] = [];
  let status = 0;
  const finishInput = Promise.withResolvers<void>();
  const stream: Stream = {
    headers,
    body: {
      async *[Symbol.asyncIterator]() {
        yield START;
        await finishInput.promise;
      },
    },
    writeHead(code) {
      status = code;
    },
    write(chunk) {
      chunks.push(Buffer.from(chunk));
      // Close input once VM emits EndMessage (0x0003), ErrorMessage (0x0002), or ShutdownMessage (0x0001).
      const written = decodeFrames(chunks);
      if (written.some((f) => f.type === 0x0003 || f.type === 0x0002 || f.type === 0x0001)) {
        finishInput.resolve();
      }
    },
    close() {
      finishInput.resolve();
    },
  };
  await serveSession(definition, handlerName, stream, {}, (level, message) => logs.push(`${level}: ${message}`));
  return { status, frames: decodeFrames(chunks), logs };
}

describe('Prior H11: endWith handles non-object throws, throwing asTerminalError, and non-finite retryAfter', () => {
  it('fails the attempt cleanly when a handler throws null, undefined, or non-finite retryAfter', async () => {
    const obj = restate.sessionObject({
      name: 'H11',
      handlers: {
        throwNull: async () => {
          throw null;
        },
        throwUndefined: async () => {
          throw undefined;
        },
        badRetryAfter: async () => {
          throw Object.assign(new Error('retry me'), { retryAfter: Number.NaN });
        },
        badMapper: {
          asTerminalError: () => {
            throw new Error('mapper exploded');
          },
          handler: async () => {
            throw new Error('original');
          },
        },
      },
    });

    for (const name of ['throwNull', 'throwUndefined', 'badRetryAfter', 'badMapper'] as const) {
      const { status, frames } = await runWire(obj, name);
      expect(status).toBe(200);
      // ErrorMessage = 0x0002
      expect(frames.some((f) => f.type === 0x0002)).toBe(true);
    }
  });
});

const skipHook: restate.HooksProvider = () => ({
  interceptor: {
    handler: async () => {
      // Intentionally does not call next()
    },
  },
});

const swallowHook: restate.HooksProvider = () => ({
  interceptor: {
    handler: async (next) => {
      try {
        await next();
      } catch {
        // Swallowed
      }
    },
  },
});

function startVm(): Vm {
  const headers: VmHeader[] = [{ key: 'content-type', value: CONTENT_TYPE }];
  const vm = new Vm(headers);
  vm.notifyInput(START);
  expect(vm.isReadyToExecute()).toBe(true);
  return vm;
}

/** Answer the VM's pending object-state reads/groups by replying to each action with Void notifications. */
function pumpVoidNotifications(vm: Vm, stop: () => boolean) {
  // ResultNotificationMessage = 0x8000, field 1 = result_id (uint32), field 4 = void (empty bytes)
  let nextResultId = 1;
  return () => {
    if (stop()) return;
    const out = vm.takeOutput();
    for (const f of decodeFrames([out])) {
      // GetState (0x0410), GetStateKeys (0x0411), Flush (0x0440), AtomicGroupAction (0x0441)
      if (f.type === 0x0410 || f.type === 0x0411 || f.type === 0x0440 || f.type === 0x0441) {
        const notif = frame(0x8000, [...uintField(1, nextResultId++), ...bytesField(4, [])]);
        vm.notifyInput(notif);
      }
    }
    while (vm.takeNotification() !== null) {}
  };
}

describe('SES-2: hook interceptors skipping next() and driver.last() error propagation', () => {
  it('ends cleanly when a hook interceptor skips next() or swallows an error', async () => {
    const obj = restate.sessionObject({
      name: 'Ses2',
      handlers: {
        skipped: { hooks: [skipHook], handler: async () => 'never' },
        swallowed: {
          hooks: [swallowHook],
          handler: async () => {
            throw new Error('boom');
          },
        },
      },
    });

    for (const name of ['skipped', 'swallowed'] as const) {
      const { status, frames } = await runWire(obj, name);
      expect(status).toBe(200);
      // EndMessage = 0x0003
      expect(frames.some((f) => f.type === 0x0003)).toBe(true);
    }
  });

  it('driver.last() rethrows non-shutdown errors while the VM is still running', () => {
    const fakeVm = {
      cancelHandle: () => 1,
      state: () => 'running',
      endSuccess: () => {
        throw new TypeError('bad output buffer');
      },
      takeOutput: () => Buffer.alloc(0),
      shouldCloseOutput: () => false,
      takeAborted: () => [],
      takeNotification: () => null,
      isCancelled: () => false,
      endStateWaits: () => {},
      clearScheduler: () => {},
    };
    const driver = new AttemptDriver(fakeVm as unknown as Vm, () => {}, { service: 'S', handler: 'h' });
    expect(() => driver.endSuccess(undefined as unknown as Uint8Array)).toThrow(TypeError);
  });
});

describe('SES-1 & SES-3: driver cleanup and inSpan rejecting with null/undefined', () => {
  it('dispose() clears scheduler, ends state waits, and stops heartbeats even when over was never set', () => {
    let waitsEnded = 0;
    let schedulerCleared = 0;
    const fakeVm = {
      cancelHandle: () => 1,
      state: () => 'running',
      takeOutput: () => Buffer.alloc(0),
      shouldCloseOutput: () => false,
      takeAborted: () => [],
      takeNotification: () => null,
      isCancelled: () => false,
      heartbeat: () => {},
      endStateWaits: () => void waitsEnded++,
      clearScheduler: () => void schedulerCleared++,
    };
    const driver = new AttemptDriver(fakeVm as unknown as Vm, () => {}, { service: 'S', handler: 'h' });
    const scope = driver.stop.open();
    expect(driver.over).toBeUndefined();
    driver.dispose();
    expect(driver.over).toBeInstanceOf(AttemptShutDown);
    expect(waitsEnded).toBe(1);
    expect(schedulerCleared).toBe(1);
    scope.release();
  });

  it('inSpan() still closes the span and rethrows original value when fn rejects with null or undefined', async () => {
    const ended: { span: number; message: string }[] = [];
    const fakeVm = {
      cancelHandle: () => 1,
      state: () => 'running',
      takeOutput: () => Buffer.alloc(0),
      shouldCloseOutput: () => false,
      takeAborted: () => [],
      takeNotification: () => null,
      isCancelled: () => false,
      endStateWaits: () => {},
      clearScheduler: () => {},
      spanStart: () => 42,
      spanEnd: (span: number, _bytes: unknown, failure: { message: string } | null) => {
        ended.push({ span, message: failure?.message ?? '' });
      },
    };
    const driver = new AttemptDriver(fakeVm as unknown as Vm, () => {}, { service: 'S', handler: 'h' });
    await expect(
      driver.inSpan('null-fail', async () => {
        throw null;
      }),
    ).rejects.toBeNull();
    await expect(
      driver.inSpan('undef-fail', async () => {
        throw undefined;
      }),
    ).rejects.toBeUndefined();
    expect(ended).toEqual([
      { span: 42, message: 'null' },
      { span: 42, message: 'undefined' },
    ]);
  });
});

describe('Prior H12: HTTP/2 safety and goAway error isolation', () => {
  it('endpoint handles destroyed responses and attaches error listeners to request and response', async () => {
    const obj = restate.sessionObject({
      name: 'H12Obj',
      handlers: { ping: async () => 'ok' },
    });
    const handler = restate.endpoint().bind(obj).handler();
    const request = Object.assign(new EventEmitter(), {
      url: '/invoke/H12Obj/ping',
      headers: { 'content-type': 'application/json' },
      httpVersionMajor: 2,
      async *[Symbol.asyncIterator]() {},
    });
    const response = Object.assign(new EventEmitter(), {
      destroyed: true,
      writableEnded: false,
      headersSent: false,
      writeHead() {
        throw new Error('stream destroyed');
      },
      write() {
        throw new Error('stream destroyed');
      },
      end() {
        throw new Error('stream destroyed');
      },
    });
    expect(() => handler(request as never, response as never)).not.toThrow();
    expect(request.listenerCount('error')).toBeGreaterThan(0);
    expect(response.listenerCount('error')).toBeGreaterThan(0);
    // Emitting errors on request/response does not crash the process.
    expect(() => request.emit('error', new Error('rst_stream'))).not.toThrow();
    expect(() => response.emit('error', new Error('rst_stream'))).not.toThrow();
  });

  it('goAway() continues shutting down remaining attempts if one close throws', async () => {
    const obj = restate.sessionObject({
      name: 'GoAwayObj',
      handlers: {
        wait: async (ctx) => {
          await new Promise<void>((resolve) => {
            ctx.request.attemptCompletedSignal.addEventListener('abort', () => resolve(), { once: true });
          });
          return 'done';
        },
      },
    });

    const startHanging = (throwOnClose: boolean) => {
      const hold = Promise.withResolvers<void>();
      let closed = false;
      const stream: Stream = {
        headers: { 'content-type': CONTENT_TYPE },
        body: {
          async *[Symbol.asyncIterator]() {
            yield START;
            await hold.promise;
          },
        },
        writeHead() {},
        write() {},
        close() {
          closed = true;
          hold.resolve();
          if (throwOnClose) throw new Error('broken h2 stream');
        },
      };
      const done = serveSession(obj, 'wait', stream);
      return { done, isClosed: () => closed };
    };

    const first = startHanging(true);
    const second = startHanging(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(() => goAway()).not.toThrow();
    await Promise.all([first.done, second.done]);
    expect(first.isClosed()).toBe(true);
    expect(second.isClosed()).toBe(true);
  });
});

describe('M-SES1 / Prior H10: view schema migration preserves original error when session dies', () => {
  it('does not mask the original error with PRAGMA query_only = 1 when a step ends the session', async () => {
    const db = await open('m-ses1', memoryStore(new Map()), { reader: true });
    await db.execute('PRAGMA query_only = 1');
    const bad = new Schema('bad', ['COMMIT']);
    const error = await apply(db, [bad], { reader: true }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/ended the transaction|session has ended/i);
    await db.close();
  });
});

describe('M-SES5 & L-SES1: signal index validation, send delay validation, multi-value headers', () => {
  it('rejects out-of-range or non-integer signal readAt indices with TerminalError (400)', async () => {
    let called = false;
    const fakeVm = {
      cancelHandle: () => 1,
      state: () => 'running',
      takeOutput: () => Buffer.alloc(0),
      shouldCloseOutput: () => false,
      takeAborted: () => [],
      takeNotification: () => null,
      isCancelled: () => false,
      endStateWaits: () => {},
      clearScheduler: () => {},
      signalRead: () => {
        called = true;
        return 2;
      },
    };
    const driver = new AttemptDriver(fakeVm as unknown as Vm, () => {}, { service: 'S', handler: 'h' });
    for (const bad of [-1, Number.NaN, 1.5, Number.POSITIVE_INFINITY, 0x1_0000_0000]) {
      await expect(driver.signalRead('sig', bad)).rejects.toMatchObject({
        name: 'TerminalError',
        code: 400,
      });
    }
    expect(called).toBe(false);
  });

  it('validates and rounds send delays in tx.send and hostOf().send', async () => {
    const target = restate.service({ name: 'T', handlers: { go: async () => {} } });
    const sent: { delay?: number }[] = [];
    const a = sqlAttempt({ map: new Map(), send: (s) => void sent.push({ delay: Number(s.delay) }) });
    await a.end(async () => {
      await a.db.transaction(async (tx) => {
        tx.send(target, { delay: 1.6 }).go();
        expect(() => tx.send(target, { delay: Number.NaN }).go()).toThrow(restate.TerminalError);
        expect(() => tx.send(target, { delay: -5 }).go()).toThrow(restate.TerminalError);
        expect(() => tx.send(target, { delay: Number.POSITIVE_INFINITY }).go()).toThrow(restate.TerminalError);
      });
    });
    expect(Number.isInteger(sent[0]?.delay)).toBe(true);
    expect(sent[0]?.delay).toBeGreaterThanOrEqual(1);
  });

  it('preserves multi-value HTTP headers passed to serveSession', async () => {
    const obj = restate.sessionObject({
      name: 'MultiHdr',
      handlers: {
        ok: async () => 'yes',
      },
    });
    // Pass content-type in an array alongside another entry: multi-value header array must not drop elements.
    const { status, frames } = await runWire(obj, 'ok', {
      'content-type': CONTENT_TYPE,
      'x-custom': ['first', 'second'],
    });
    expect(status).toBe(200);
    expect(frames.some((f) => f.type === 0x0003)).toBe(true);
  });
});

describe('Prior H13, M-SES2 & M-SES4: native VmStore shutdown mapping, multi-statement parentSpan, commit_alone errors', () => {
  it('Prior H13: maps VM shutdown during VmStore commit to AttemptShutDown', async () => {
    const vm = startVm();
    const driver = new AttemptDriver(vm, () => {}, { service: 'S', handler: 'h' });
    vm.setScheduler(() => driver.scheduleTick());
    const db = await openOnVm('h13-shut', vm);
    // Start a write that awaits the AtomicGroupAction notification, then shut down the VM.
    const writing = db.execute('CREATE TABLE t (n INTEGER)');
    await new Promise((r) => setTimeout(r, 10));
    driver.notifyInputClosed();
    await expect(writing).rejects.toBeInstanceOf(AttemptShutDown);
    // Subsequent call against the shut-down VM also maps suspended error to AttemptShutDown.
    await expect(openOnVm('h13-shut-after', vm)).rejects.toBeInstanceOf(AttemptShutDown);
    await db.close();
    driver.dispose();
  });

  it('M-SES4: write-less tx.send() classifies view refusal as SqlError and real VM failure as non-SqlError', async () => {
    // 1. Deterministic view refusal matches VmStore::begin (`SqlError`).
    {
      const vm = startVm();
      let done = false;
      vm.setScheduler(pumpVoidNotifications(vm, () => done));
      const viewDb = await openOnVm('m-ses4-view', vm, { reader: true });
      const err = await viewDb
        .transaction(async (tx) => {
          tx.commitWith({
            sends: [{ target: { service: 'S', handler: 'h' }, input: new Uint8Array() }],
          });
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      done = true;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).name).toBe('SqlError');
      expect((err as Error).message).toMatch(/view writes no state/);
      await viewDb.close();
      vm.clearScheduler();
    }

    // 2. Real VM failure during write-less `commit_alone` on a writable DB stays non-SqlError.
    {
      const vm = startVm();
      let done = false;
      vm.setScheduler(pumpVoidNotifications(vm, () => done));
      const db = await openOnVm('m-ses4-vm', vm);
      const err = await db
        .transaction(async (tx) => {
          tx.commitWith({
            sends: [{ target: { service: 'S', handler: 'h' }, input: new Uint8Array() }],
            parentSpan: 9999,
          });
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      done = true;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).name).not.toBe('SqlError');
      await db.close();
      vm.clearScheduler();
    }
  });

  it('M-SES2: preserves parentSpan across multi-statement auto-commits in queryColumns', async () => {
    const vm = startVm();
    const atomicGroupBodies: Buffer[] = [];
    let nextResultId = 1;
    let done = false;
    vm.setScheduler(() => {
      if (done) return;
      const out = vm.takeOutput();
      for (const f of decodeFrames([out])) {
        if (f.type === 0x0441) atomicGroupBodies.push(Buffer.from(f.body));
        if (f.type === 0x0410 || f.type === 0x0411 || f.type === 0x0440 || f.type === 0x0441) {
          const notif = frame(0x8000, [...uintField(1, nextResultId++), ...bytesField(4, [])]);
          vm.notifyInput(notif);
        }
      }
      while (vm.takeNotification() !== null) {}
    });
    const db = await openOnVm('m-ses2-span', vm);
    await db.execute('CREATE TABLE t (n INTEGER)');
    const spanId = vm.spanStart('multi');
    atomicGroupBodies.length = 0;
    // Multi-statement SQL inside spanId must carry parent_span_id (field 13 of AtomicGroupAction) on every commit.
    await db.queryColumnsNow('INSERT INTO t VALUES (1); INSERT INTO t VALUES (2)', undefined, spanId);
    expect(atomicGroupBodies.length).toBeGreaterThanOrEqual(1);
    const spanTag = Buffer.from([13 << 3, spanId]);
    for (const body of atomicGroupBodies) expect(body.includes(spanTag)).toBe(true);
    // A failing statement with parentSpan must still clear `with_commit` via CommitGuard.
    await expect(db.queryColumnsNow('SELECT * FROM missing', undefined, spanId)).rejects.toThrow(/missing/);
    // Subsequent commit outside span must NOT inherit the cleared parentSpan.
    atomicGroupBodies.length = 0;
    await db.queryColumnsNow('INSERT INTO t VALUES (3)');
    expect(atomicGroupBodies.length).toBe(1);
    expect(atomicGroupBodies[0]!.includes(spanTag)).toBe(false);
    done = true;
    await db.close();
    vm.clearScheduler();
  });
});
