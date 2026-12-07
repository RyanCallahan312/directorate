import { control } from "../control.ts";

const panelReplyGuard = (assertionId: string) => ({
  assertionId,
  caseId: "panel-reply-privacy",
  file: "test/plugin-review/core.test.ts",
  title:
    "panel: seats assigned at launch, separate reads, credit across seats, a gate for missing seats, one combined report",
});

export const dispatchAgents = [
  control({
    edits: [
      {
        file: "src/ledger/add.ts",
        find: "by.role === SeatAgent ? [] : nearby(ledger, verifiedAnchor)",
        replace: "nearby(ledger, verifiedAnchor)",
      },
    ],
    guards: [panelReplyGuard("seat-filing-hides-peer")],
    id: "PP1",
    mutation: "the filing receipt includes nearby findings for every role",
    rule: "a Seat's filing receipt never exposes a peer's finding text",
  }),
  control({
    edits: [
      {
        file: "src/ledger/note.ts",
        find: `\`Noted (\${input.kind}).\``,
        replace: `\`Noted (\${input.kind}). \${ledger.entries.map((entry) => entry.title).join(", ")}\``,
      },
    ],
    guards: [panelReplyGuard("seat-note-hides-findings")],
    id: "PP2",
    mutation: "the note receipt appends dossier titles",
    rule: "a Seat's note receipt never exposes finding text",
  }),
  control({
    edits: [
      {
        file: "src/ledger/list.ts",
        find: "picked: pick,",
        replace: "picked: ledger.entries,",
      },
    ],
    guards: [panelReplyGuard("compliance-details-hide-unselected")],
    id: "PP3",
    mutation:
      "full details include all entries regardless of the requested IDs",
    rule: "Compliance's full-details reply returns only the requested findings",
  }),
  control({
    edits: [
      {
        file: "src/ledger/show.ts",
        find: `\${carried(seal, e)}\`\n    : [`,
        replace: `\${carried(seal, e)} \${e.brief ?? ""}\`\n    : [`,
      },
    ],
    guards: [panelReplyGuard("compliance-overview-hides-briefs")],
    id: "PP4",
    mutation:
      "the one-line overview appends the full evidence brief to each title",
    rule: "Compliance's one-line overview shows titles without their evidence briefs",
  }),
  control({
    edits: [
      {
        file: "src/ledger/verdict.ts",
        find: `\${entry.id} → \${input.verdict}.`,
        replace: `\${entry.id} → \${input.verdict}. \${entry.title}: \${entry.brief ?? ""}`,
      },
    ],
    guards: [panelReplyGuard("compliance-verdict-hides-findings")],
    id: "PP5",
    mutation:
      "the verdict receipt echoes the decided finding's title and evidence brief",
    rule: "Compliance's verdict receipts omit the finding's dossier text",
  }),
  control({
    edits: [
      {
        file: "src/dispatch/post.ts",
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
        file: "src/agents/access.ts",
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
  control({
    edits: [
      {
        file: "src/dispatch/launch.ts",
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
        file: "src/agents/permission-policy.ts",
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
  control({
    edits: [
      {
        file: "src/agents/access.ts",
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
