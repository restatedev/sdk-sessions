// The attempt's VM (`src/vm.ts`, `native/src/vm.rs`) on the wire: shared-core's
// explicit recovery state machine, fed the bytes Restate would send and read
// back the bytes it would get. Nothing of @restatedev/sessions stands between,
// and no SDK: this is the binding alone.
import { describe, expect, it } from 'vitest';
import { isShutDown, Vm } from '../src/vm.ts';
import { bytes, frame, uint } from './wire.ts';
import { drain, startedVm as started, TYPE, types, V8, value } from './vm-support.ts';

describe('the attempt VM on the wire', () => {
  it('negotiates the service protocol and answers a response head', () => {
    const vm = new Vm([{ key: 'content-type', value: V8 }], true);
    expect(vm.getResponseHead()).toEqual({
      statusCode: 200,
      headers: [{ key: 'content-type', value: V8 }],
    });
    expect(vm.state()).toBe('starting');
  });

  it('is ready once the start and the input are in, and gives the input', () => {
    const vm = new Vm([{ key: 'content-type', value: V8 }], true);
    vm.notifyInput(
      frame(TYPE.start, [...bytes(1, [1, 2, 3, 4]), ...bytes(2, 'inv_test'), ...uint(3, 1), ...bytes(6, 'thekey')]),
    );
    expect(vm.isReadyToExecute()).toBe(false);
    vm.notifyInput(frame(TYPE.input, bytes(14, value('"hello"'))));
    expect(vm.isReadyToExecute()).toBe(true);
    const input = vm.input();
    expect(input.invocationId).toBe('inv_test');
    expect(input.key).toBe('thekey');
    expect(Buffer.from(input.input).toString()).toBe('"hello"');
    expect(vm.state()).toBe('running');
  });

  it('a request/response transport fails the invocation at once', () => {
    const vm = new Vm([{ key: 'content-type', value: V8 }], false);
    // Nothing is asked of it: the attempt is over before the handler starts.
    expect(vm.state()).toBe('closed');
    expect(types(vm.takeOutput())).toContain(TYPE.error);
  });

  it('[A-7] the cancel signal shows in isCancelled, with no notification of its own', () => {
    const vm = started('"hello"');
    expect(vm.isCancelled()).toBe(false);
    vm.notifyInput(frame(TYPE.signal, [...uint(2, 1), ...bytes(4, [])]));
    expect(vm.isCancelled()).toBe(true);
    expect(drain(vm)).toEqual([]);
  });

  it('end writes the output and closes the attempt', () => {
    const vm = started('"hello"');
    vm.endSuccess(Buffer.from('"done"'));
    expect(types(vm.takeOutput())).toEqual([TYPE.output, TYPE.end]);
    expect(vm.state()).toBe('closed');
  });

  it('[A-4] closing the input while the handler runs shuts the attempt down', () => {
    const vm = started('"hello"');
    const handle = vm.call('Store', 'reserve', Buffer.from('"x"'));
    vm.takeOutput();
    vm.notifyInputClosed();
    // The call is never answered: taking notifications says the attempt is over.
    let thrown: unknown;
    try {
      drain(vm);
    } catch (error) {
      thrown = error;
    }
    expect(isShutDown(thrown)).toBe(true);
    expect(handle.result).toBeTypeOf('number');
    expect(vm.state()).toBe('closed');
  });

  it('a handler that fails the attempt writes an error, and ends no invocation', () => {
    const vm = started('"hello"');
    vm.notifyError('the model is down', 'at model.ts:1');
    expect(types(vm.takeOutput())).toEqual([TYPE.error]);
    expect(vm.state()).toBe('closed');
  });
});
