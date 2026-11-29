// Aborts runs that another invocation left in pi's storage, before this
// invocation's own work. A run is left when its invocation was cancelled while
// no work held the stop signal (the attempt had ended, or it was between
// requests), or crashed while stopping. Restate considers that turn over, but
// `Harness.open` would dispatch its tasks again and ask the model for a message
// whose invocation ended. `Conversation.abort()` commits abort marks first, so
// the run's tasks run their abort handlers, not their progress, and its inputs
// settle unanswered. The run of an earlier attempt of this invocation is kept:
// the retry resumes it.
import type { Harness } from '@earendil-works/pi-durable';
import type * as restate from '@restatedev/sessions';

/** The chord context the Harness takes. */
type Context = Parameters<Harness['inspect']>[0];

/** Whether pi request id `requestId` belongs to invocation `id`: equal to it, or prefixed `<id>:`. */
const ours = (requestId: string, id: string) => requestId === id || requestId.startsWith(`${id}:`);

/**
 * Aborts the runs of conversations that hold a live input of an invocation
 * other than the one of `ctx`. Call it before this invocation's work (a prompt, a
 * compaction, a wait). An input without a request id is not a prompt, and pi's
 * internal writes are not runs: both are left alone.
 */
export async function abortLeft(ctx: restate.SessionContext, harness: Harness, context: Context): Promise<void> {
  const { submissions } = await harness.inspect(context);
  const left = new Set(
    submissions.flatMap((s) =>
      s.type === 'input' && s.requestId !== undefined && !ours(s.requestId, ctx.request.id) ? [s.conversationId] : [],
    ),
  );
  for (const id of left) await (await harness.conversation(id, context))?.abort(context);
}
