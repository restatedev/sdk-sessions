// Wraps pi's tool registry (`Harness.open({ registry })`) so that each tool call
// runs in a `ctx.stoppable` scope and gets the stop signal in
// `context.abortSignal`. The tool's `execute` runs inside the scope, so a
// `ctx.suspendable` in it finds the scope through the async context. The
// Harness reads the registry through this wrapper, so tools of any extension,
// installed at any time, are covered without patching pi-durable. A wrapper an
// extension declares (`wrapTool`) wraps the kept tool, so its code before and
// after the tool runs outside the scope. On a cancellation pi records a
// stopped call as failed, and the next model request, aborted as it starts,
// ends the run. A tool that ignores the signal runs to its end.
import { withAbortSignal } from '@earendil-works/chord/context';
import type { Extension, RegistryReader, RegistrySnapshot, ToolRegistration } from '@earendil-works/pi-durable';
import type * as restate from '@restatedev/sessions';

/**
 * Wraps `registry` so that each tool keeps the attempt of `ctx` alive while it
 * runs and gets the stop signal in its context:
 *
 *   await Harness.open(storage, { models: keptModels(ctx, models), registry: keptTools(ctx, registry) }, context);
 *
 * The registry may keep changing: each snapshot is wrapped as it is read.
 */
export function keptTools<Tool extends ToolRegistration>(
  ctx: restate.SessionContext,
  registry: RegistryReader<Tool>,
): RegistryReader<Tool> {
  // Wrap each object once: the Harness reads snapshots often and may compare their parts by identity.
  const snapshots = new WeakMap<RegistrySnapshot<Tool>, RegistrySnapshot<Tool>>();
  const extensions = new WeakMap<Extension<Tool>, Extension<Tool>>();
  const tools = new WeakMap<Tool, Tool>();
  const keptTool = (tool: Tool): Tool => {
    let kept = tools.get(tool);
    if (kept === undefined) {
      kept = {
        ...tool,
        execute: (args, api, context) =>
          ctx.stoppable((signal) => tool.execute(args, api, withAbortSignal(signal, context))),
      };
      tools.set(tool, kept);
    }
    return kept;
  };
  const keptExtension = (extension: Extension<Tool>): Extension<Tool> => {
    let kept = extensions.get(extension);
    if (kept === undefined) {
      kept = extension.tools === undefined ? extension : { ...extension, tools: extension.tools.map(keptTool) };
      extensions.set(extension, kept);
    }
    return kept;
  };
  const keptSnapshot = (snapshot: RegistrySnapshot<Tool>): RegistrySnapshot<Tool> => {
    let kept = snapshots.get(snapshot);
    if (kept === undefined) {
      const installed = snapshot.installed().map(keptExtension);
      kept = {
        installed: () => installed,
        extension: (name) => {
          const extension = snapshot.extension(name);
          return extension === undefined ? undefined : keptExtension(extension);
        },
        tools: () =>
          snapshot
            .tools()
            .map(({ extension, tool }) => ({ extension: keptExtension(extension), tool: keptTool(tool) })),
        sections: () =>
          snapshot.sections().map(({ extension, section }) => ({ extension: keptExtension(extension), section })),
        tasks: () => snapshot.tasks(),
        task: (name) => snapshot.task(name),
      };
      snapshots.set(snapshot, kept);
    }
    return kept;
  };
  return {
    snapshot: () => keptSnapshot(registry.snapshot()),
    subscribe: (listener) => registry.subscribe(listener),
  };
}
