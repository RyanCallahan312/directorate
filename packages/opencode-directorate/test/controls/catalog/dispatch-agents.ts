import { control, regression } from "../control.ts";

export const dispatchAgents = [
  regression({
    edits: [
      {
        file: "src/feature/dispatch/decision.ts",
        find: "  seen.read.last === seen.again.last &&\n",
        replace: "",
      },
    ],
    guards: [
      {
        failure:
          "a run whose history moved on within the same millisecond stays running",
        file: "test/pure-platform/dispatch-stands.ts",
        title:
          "a recovery read whose history moved on within the same millisecond leaves the run running, though the times match",
      },
    ],
    id: "P3a",
    mutation:
      "`stands` no longer requires the history's last message to be the one the recovery read saw",
    rule: "a recovery read settles a run only while it is still the session's latest word (plan §7 control 3)",
  }),
  regression({
    edits: [
      {
        file: "src/feature/dispatch/post.ts",
        find: '    Effect.asSome,\n    beforeHookDeadline("the review"),\n    Effect.orElseSucceed(() => Option.none<A>())',
        replace:
          '    Effect.timeoutOption("11 seconds"),\n    Effect.orElseSucceed(() => Option.none<A>())',
      },
    ],
    guards: [
      {
        failure:
          "the hook returned at its 10-second deadline of the test clock",
        file: "test/dispatch-services/dispatch-hook-deadline.test.ts",
        title:
          "a launch hook returns within 10 seconds while the review is busy, and the launch and its child are still recorded",
      },
    ],
    id: "A1",
    mutation:
      "a hook waits for its review write 11 seconds, a second past its deadline",
    rule: "a host hook waits at most 10 s for a review write (audit N1)",
  }),
  control({
    edits: [
      {
        file: "src/feature/dispatch/post.ts",
        find: "      : (undelivered(cause) ? owe : Effect.void).pipe(",
        replace: "      : Effect.void.pipe(",
      },
    ],
    guards: [
      {
        failure: "the owed event was applied again",
        file: "test/ship-lifecycle/tap-shares.test.ts",
        title:
          "a review write the tap stopped waiting for that never reached its review owes its event: the tap applies it again before the next one",
      },
    ],
    id: "F3b",
    mutation:
      "a tap write that never reached its review (the activation closed first) is only logged: its event is not owed, so no tap applies it again",
    rule: "a share is done only once its event is committed, or on its way and recoverable: an undelivered review write owes its event to its Location's next tap (final audit defect 3)",
  }),
  control({
    edits: [
      {
        file: "src/feature/agents/access.ts",
        find: `beforeHookDeadline(\`the record of \${sessionID}\`),`,
        replace: "",
      },
    ],
    guards: [
      {
        failure:
          "permission.evaluate returned within 10s of the test clock (took longer)",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "permission.evaluate returns within 10 seconds when the host never answers, refusing a caller it could not name",
      },
    ],
    id: "H2c",
    mutation:
      "permission.evaluate reads the session's record (for a request that names no agent) with no bound",
    rule: "permission.evaluate answers within 10 seconds, and fails closed (refuses) a caller whose record the host did not hand over in time (plan R6)",
  }),
  regression({
    edits: [
      {
        file: "src/feature/dispatch/post.ts",
        find: "    Cause.hasInterruptsOnly(cause)\n      ? owe\n",
        replace: "    Cause.hasInterruptsOnly(cause)\n      ? Effect.void\n",
      },
    ],
    guards: [
      {
        failure: "its event is owed again to its Location's tap",
        file: "test/ship-lifecycle/tap-shares.test.ts",
        title:
          "a review write interrupted before it was answered (its activation closed first) owes its event to its Location's tap, and its review a reconciliation",
      },
    ],
    id: "Q6b",
    mutation: "a tap write interrupted before it was answered owes nothing",
    rule: "a tap write that may never have run owes its event, even when only an interruption says so (acceptance audit defect 6)",
  }),
  regression({
    edits: [
      {
        file: "src/feature/dispatch/launch.ts",
        find: `beforeHookDeadline(\`the seal \${id}\`),`,
        replace: "",
      },
    ],
    guards: [
      {
        failure:
          "tool.execute.before returned within 10s of the test clock (took longer)",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "the subagent hooks return within 10 seconds when the disk never answers: a resumed child's tool call, and a result for a reported review's launch",
      },
    ],
    id: "Q3c",
    mutation:
      "a resumed child's tool call reads its review's seal from the local disk with no bound",
    rule: "no Directorate hook waits more than 10 seconds, on the local disk either: the subagent hooks read a seal within the deadline (acceptance audit defect 3)",
  }),
  control({
    edits: [
      {
        file: "src/feature/agents/permission-policy.ts",
        find: "LaunchBudgetDecisionSchema.cases.RefuseUnconfirmed.make({})",
        replace: "LaunchBudgetDecisionSchema.cases.LeaveToHost.make({})",
      },
    ],
    guards: [
      {
        failure: "a dispatch whose review could not be confirmed is refused",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a Directorate dispatch for an unlocked review is decided at once from its live actor, even with the host and the disk wedged; one whose review cannot be confirmed within 10 seconds is refused, retryably",
      },
      {
        failure: "a dispatch whose review could not be confirmed is refused",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a Directorate dispatch for a locked review is decided at once from its live actor, even with the host and the disk wedged; one whose review cannot be confirmed within 10 seconds is refused, retryably",
      },
    ],
    id: "Q4",
    mutation:
      "a Directorate dispatch whose review cannot be confirmed within the hook's deadline is left to the host's rules (allowed)",
    rule: "budget enforcement fails closed: a Directorate dispatch whose review the hook cannot confirm in time is refused, retryably (acceptance audit defect 4)",
  }),
  regression({
    edits: [
      {
        file: "src/feature/agents/access.ts",
        find: "        const mustConfirm = mustConfirmLaunch(decision.child, role);",
        replace:
          "        const mustConfirm = mustConfirmLaunch(decision.child, agentNamed(event.agent));",
      },
    ],
    guards: [
      {
        failure:
          "a Directorate agent's launch is refused when its review could not be confirmed, though the request named no agent",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a dispatch whose request names no agent is judged by the session's agent: a Directorate agent's launch of any subagent is refused when its review cannot be confirmed within 10 seconds; another agent's is never refused because a lookup timed out",
      },
    ],
    id: "W3",
    mutation:
      "the fail-closed dispatch rule judges the caller by the request's agent alone, not the session's agent a request that names none resolves to",
    rule: "any subagent a Directorate agent launches, named or resolved from its session, is refused when its review cannot be confirmed in time (acceptance audit 2, defect 3)",
  }),
];
