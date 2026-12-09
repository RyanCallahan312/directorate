import { control } from "../control.ts";

const broadcastGuard = (assertionId: string) => ({
  assertionId,
  caseId: "intent-brief-broadcast",
  file: "test/plugin-core/intent-brief.test.ts",
  title:
    "every Auditor, Seat, and Compliance launch receives the frozen brief verbatim and no peer entries",
});

export const reviewIntent = [
  control({
    edits: [
      {
        file: "src/dispatch/launch.ts",
        find: "...(seal.brief && { prompt: withBrief(launch.prompt, seal.brief) }),",
        replace: "",
      },
    ],
    guards: [broadcastGuard("brief-reaches-worker")],
    id: "IB1",
    mutation: "launches go out without the intent brief",
    rule: "every Auditor, Seat, and Compliance assignment carries the frozen intent brief",
  }),
  control({
    edits: [
      {
        file: "src/review/brief.ts",
        find: "[prompt.trimEnd(), briefBlock(brief)].filter(Boolean)",
        replace:
          '[prompt.trimEnd(), briefBlock(brief), "Peer-only division finding"].filter(Boolean)',
      },
    ],
    guards: [broadcastGuard("brief-hides-peers")],
    id: "IB2",
    mutation: "every appended assignment gains a peer finding's title",
    rule: "an appended assignment carries the brief and no peer dossier entries",
  }),
  control({
    edits: [
      {
        file: "src/agents/permission-policy.ts",
        find: "return child && awaitsIntent",
        replace: "return false",
      },
    ],
    guards: [
      {
        assertionId: "dispatch-waits",
        caseId: "intent-stage-sha-pause",
        file: "test/plugin-core/intent-gate.test.ts",
        title:
          "a request to re-check a commit outside the sealed range pauses every dispatch until the requester confirms",
      },
    ],
    id: "IG1",
    mutation: "launch admission ignores a paused intent check",
    rule: "no Auditor, Seat, or Compliance is dispatched while the intent check awaits the requester",
  }),
  control({
    edits: [
      {
        file: "src/review/lifecycle/capture.ts",
        find: "? yield* intentStage(captured, input.intent)",
        replace: "? captured",
      },
    ],
    guards: [
      {
        assertionId: "pause-before-dispatch",
        caseId: "intent-stage-sha-pause",
        file: "test/plugin-core/intent-gate.test.ts",
        title:
          "a request to re-check a commit outside the sealed range pauses every dispatch until the requester confirms",
      },
    ],
    id: "IG2",
    mutation: "a fresh seal skips Stage 0",
    rule: "Stage 0 freezes the brief and gate onto the seal before its first commit",
  }),
  control({
    edits: [
      {
        file: "src/review/intent-stage.ts",
        find: "known.some((k) => k.startsWith(sha))",
        replace: "known.length > 0",
      },
    ],
    guards: [
      {
        assertionId: "sha-flagged",
        caseId: "intent-gate-sha",
        file: "test/review-intent-stage.test.ts",
        title: "a named commit outside the sealed range pauses the review",
      },
    ],
    id: "IG3",
    mutation: "every named commit counts as sealed",
    rule: "a commit the request names outside the sealed range is a conflict",
  }),
  control({
    edits: [
      {
        file: "src/review/intent-stage.ts",
        find: "(ctx.changedLines >= LARGE_DIFF_LINES || ctx.changedFiles >= LARGE_DIFF_FILES)",
        replace: "true",
      },
    ],
    guards: [
      {
        assertionId: "clean-proceeds",
        caseId: "intent-stage-clean",
        file: "test/plugin-core/intent-gate.test.ts",
        title:
          "a clear request matching the change proceeds with no confirmation turn",
      },
    ],
    id: "IG4",
    mutation: "every change counts as large",
    rule: "a clear request whose target, goal, and diff align proceeds with no confirmation",
  }),
  control({
    edits: [
      {
        file: "src/review/intent-stage.ts",
        find: ".filter((s) => !excludes(exclusions, s.path))",
        replace: "",
      },
    ],
    guards: [
      {
        assertionId: "exclusion-holds",
        caseId: "intent-formalize",
        file: "test/review-intent-stage.test.ts",
        title:
          "formalize: stated claims stand; inferred ones fill gaps from commits or the PR and never cross a stated exclusion",
      },
    ],
    id: "IG5",
    mutation: "inferred scope ignores stated exclusions",
    rule: "an inferred claim never overrides a user-stated exclusion",
  }),
];
