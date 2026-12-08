# Approvals and long waits

A human approval has a distinct lifecycle from the chat that requests it. Create a durable decision record identified by the requested operation. The agent can suspend while a reviewer resolves the decision independently. When it resumes, the same request should see the same decision.

## Give the wait its own key

A representative pi or LangGraph tool calls a shared handler of an approval workflow. That handler reads a durable promise, and a reviewer endpoint resolves it. Use a key built around the approval's identity and make the call idempotent. Validate that the reviewer is authorized to resolve that particular request.

```mermaid
sequenceDiagram
    participant A as Agent tool
    participant R as Restate
    participant W as Approval workflow
    participant H as Reviewer
    A->>R: RPC to decision in suspendable scope
    R->>W: Await decision promise
    Note over A,R: Agent invocation can suspend
    H->>W: Resolve the decision
    W-->>R: Return decision
    R->>A: Start a new attempt
    A->>R: Reissue keyed RPC
    R-->>A: Same decision
    A->>A: Store result and continue turn
```

In this pattern the approval service owns the durable promise and the agent's framework owns the tool result. The application owns the approval rules. Enforce those rules when applying the approved effect. A model's description of an approval is insufficient evidence for the service that performs it.

```ts
const approvals = restate.workflow({
  name: 'approvals',
  handlers: {
    run: async () => {},
    decision: async (ctx: restate.WorkflowSharedContext) => ctx.promise<boolean>('decision'),
    decide: async (ctx: restate.WorkflowSharedContext, approved: boolean) =>
      ctx.promise<boolean>('decision').resolve(approved),
  },
});
```

This example shows the decision store. The app supplies authorization and a way to list and route pending requests. Call `decision` from the tool under `ctx.suspendable`. The workflow's one-time `run` is not a repeatable read endpoint and calling it again after suspension fails.

## Plan for stop and late decisions

A cancellation while the agent is suspended can leave its callee decision invocation waiting. Decide what should happen to unanswered approvals and how to reconcile decisions that arrive after an abandoned chat. If an effect must be prevented after cancellation, enforce that condition where the effect commits.

The direct alternative is an [invocation signal](../sessions/signals.md), such as `approval.readAt(0)`. It belongs to one Restate invocation and can wake that invocation by ID. Choose a separate workflow key when the approval needs durable identity beyond the original invocation.

For OpenCode, a suspended tool can be replaced by a model continuation that never calls the tool again. Prefer a direct awaited RPC when the attempt must consume the result, or design your application to handle any outcome by checking the decision and the effect separately.

[Approval pattern in the repository](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/tools.md#waiting-for-a-person) · [Complete workflow and pi tool example](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/examples/docs/tools-approval.ts) · [Suspension of turns](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/semantics.md#5-suspension-in-a-turn).
