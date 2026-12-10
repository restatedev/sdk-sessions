# Approvals and long waits

An agent often needs a human to review a high-risk action — issuing a refund, deploying to production, or wiring funds — before continuing. A human might take thirty seconds or three days to respond. Holding an open Node process or HTTP connection for three days is untenable, and putting the approval endpoint on the agent's own key would deadlock behind the waiting turn.

The clean pattern gives the approval **its own Restate workflow key**, lets the agent tool **suspend**, and resumes the turn transparently when a reviewer decides.

## The workflow approval pattern

Define a tiny Restate workflow (`approvals`) keyed by the unique approval ID, exposing two **shared** handlers: `decision` (awaited by the agent tool) and `decide` (called by the reviewer's UI or Slack webhook):

```ts
import * as restate from '@restatedev/sessions';
import { defineTool } from '@earendil-works/pi-durable';
import { int, obj } from '@earendil-works/pi-schema';

export const approvals = restate.workflow({
  name: 'approvals',
  handlers: {
    // Unused one-time run handler — NEVER await run() across a suspension!
    run: async () => {},
    // Shared handler: safe to re-invoke / re-attach after suspension
    decision: async (ctx: restate.WorkflowSharedContext, _request: { from: number; to: number; amount: number }) =>
      ctx.promise<string>('decision'),
    // Shared handler: called by an authorized reviewer backend
    decide: async (ctx: restate.WorkflowSharedContext, outcome: string) =>
      ctx.promise<string>('decision').resolve(outcome),
  },
});

export const requestApprovalTool = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'request_approval',
    description: 'Ask a human reviewer to approve a transfer before proceeding',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    replay: 'safe',
    execute: async (request, { callId }) => {
      const approvalKey = `${ctx.key}:${callId}`;
      const decision = await ctx.suspendable(() =>
        ctx.rpc(approvals, approvalKey, { idempotencyKey: approvalKey }).decision(request),
      );
      return { output: [{ type: 'text', text: decision }] };
    },
  });
```

### Why a workflow **shared** handler — never `run`?

When the agent suspends and later wakes up on Attempt 2, its handler starts from line 1 and re-issues `ctx.rpc(approvals, approvalKey, { idempotencyKey: approvalKey }).decision(request)`.

- On a workflow's **`run`** handler, Restate forbids re-invoking the same workflow key once started — Attempt 2 would fail immediately with `TerminalError: "the workflow method was already invoked"`!
- On a workflow's **shared** handler (`decision`), passing the same `idempotencyKey` attaches cleanly to the existing invocation and returns the resolved durable promise value immediately.

```mermaid
sequenceDiagram
    participant U as User
    participant A1 as Agent Attempt 1
    participant R as Restate Server
    participant W as approvals / key:callId
    participant Rev as Reviewer UI
    participant A2 as Agent Attempt 2

    U->>A1: "Wire $5,000 to vendor X"
    A1->>W: ctx.suspendable -> rpc(approvals, key:callId).decision(req)
    Note over A1,R: Inactivity timeout -> Attempt 1 shuts down (0 MB Node RAM)
    Note over R: Agent invocation SUSPENDED (key lock held)
    Rev->>W: POST /approvals/key:callId/decide ("approved")
    W-->>R: decision() resolves with "approved"
    R->>A2: Wake agent (StartMessage, attempt = 2)
    A2->>A2: Adapter loads stored tool call (same callId!)
    A2->>R: Re-issue rpc(approvals, key:callId, { idempotencyKey })
    R-->>A2: Immediate cached result: "approved"
    A2->>A2: Commit tool result -> call model -> final reply
    A2-->>U: "Approved and completed."
```

## Choosing between a workflow approval and an invocation signal

| Criterion              | Separate `approvals` workflow                                                        | `ctx.invocation.signal(name).readAt(index)`                                     |
| ---------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| **Lifetime**           | Independent of the agent invocation — survives invocation cancellation or completion | Scoped to one `ctx.request.id` — vanishes when that invocation ends             |
| **Addressable by**     | Business / tool key (`${ctx.key}:${callId}`)                                         | Restate invocation ID (`inv_...`)                                               |
| **Auditability**       | Workflow durable promise remains inspectable after the turn finishes                 | Signal log disappears once the invocation is garbage-collected                  |
| **Multi-event stream** | One durable promise per named promise key                                            | Ordered append-only sequence (`index = 0, 1, 2, ...`)                           |
| **Best for**           | Human approvals, ticket reviews, compliance sign-offs                                | Streaming external callbacks or multi-vote coordination bound to one invocation |

## Security, late decisions, and cancellation

Three production concerns deserve explicit design — never leave them to the LLM:

1. **Enforce approval at the effect boundary, not just in the prompt.** A model's text claiming _"The supervisor approved this"_ is **not** proof of authorization. Have the downstream effect service verify the durable `approvals` record (or require a signed token returned by `decide`) before transferring money or mutating sensitive state.
2. **Authorize the reviewer.** The minimal `decide` handler above resolves unconditionally. In production, verify the reviewer's identity, role, and permission to approve that specific `approvalKey`, and record who decided and when in an application table so reviewers have a pending-approvals inbox.
3. **Handle cancellation while suspended (Rule `S-24`).** If a user hits Stop while the agent is suspended on `approvals.decision()`, Restate cancels the **agent** invocation, **not** the waiting `approvals/decision` invocation! That approval record stays open until expired or rejected. If your system must reject late approvals for abandoned turns, record turn cancellation or check the turn's status before applying the approved effect.

## OpenCode caveat for suspended waits

In **pi** and **LangGraph**, waking from `ctx.suspendable` resumes the exact interrupted tool call under the same `callId`, so the tool immediately collects the cached `approvals.decision()` result and hands it to the model.

In **OpenCode**, suspending a tool via `ctx.suspendable` causes `SessionRestart` on resume to mark the tool interrupted and ask the model what to do next — and the model might finish without re-calling `request_approval` at all! If you use OpenCode for approval flows, either:

- Split the approval into an explicit application workflow that submits a follow-up turn once approved, or
- Verify both the approval record and the resulting effect outside the model's conversation text.

Next, learn how to cancel an in-flight turn safely — and avoid the owed-cancellation trap — in [Stopping a turn](steering.md).

[Approval pattern](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/tools.md#waiting-for-a-person) · [Complete workflow + pi example](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/examples/docs/tools-approval.ts) · [Suspension semantics](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/semantics.md#5-suspension-in-a-turn)
