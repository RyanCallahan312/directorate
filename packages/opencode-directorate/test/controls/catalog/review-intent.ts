import { control } from "../control.ts";

const broadcastGuard = (assertionId: string) => ({
  assertionId,
  caseId: "intent-brief-broadcast",
  file: "test/plugin-core/intent-brief.test.ts",
  title:
    "every Auditor, Seat, and Compliance launch receives the frozen brief verbatim and no peer entries",
});

const onceGuard = {
  assertionId: "brief-once",
  caseId: "prep-fork-plugin",
  file: "test/plugin-review/prep-fork.test.ts",
  title:
    "a seeding host runs each fresh Auditor in a seeded child of the Liaison, and filing the review removes every fork no run claimed",
};

export const reviewIntent = [
  control({
    edits: [
      {
        file: "src/dispatch/launch.ts",
        find: "              seal.brief && { prompt: withBrief(launch.prompt, seal.brief) },",
        replace: "              undefined,",
      },
    ],
    guards: [broadcastGuard("brief-reaches-worker")],
    id: "IB1",
    mutation: "launches go out without the intent brief",
    rule: "every Auditor, Seat, and Compliance assignment of an unseeded launch carries the frozen intent brief",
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
        file: "src/dispatch/launch.ts",
        find: "            onSome: (sessionID) => ({ sessionID }),",
        replace:
          "            onSome: (sessionID) => ({\n              sessionID,\n              ...(seal.brief && { prompt: withBrief(launch.prompt, seal.brief) }),\n            }),",
      },
    ],
    guards: [onceGuard],
    id: "IB3",
    mutation: "a seeded launch's assignment carries the brief again",
    rule: "a worker sees the brief once: in its seeded prep prefix or else in its assignment",
  }),
  control({
    edits: [
      {
        file: "src/dispatch/prep.ts",
        find: '    seal.brief ? briefBlock(seal.brief) : "",',
        replace: '    "",',
      },
    ],
    guards: [onceGuard],
    id: "IB4",
    mutation: "the prep prefix leaves out the brief",
    rule: "a seeded worker receives the brief in its prep prefix",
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
        find: "const seal = yield* intentStage(captured, input.intent);",
        replace: "const seal = captured;",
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
  control({
    edits: [
      {
        file: "src/review/intent-stage.ts",
        find: "  if (!isComplete(ctx.history)) {\n    return [];\n  }\n\n  const { commits } = ctx.history;",
        replace:
          "  const commits = HistorySchema.match(ctx.history, {\n    Complete: (h) => h.commits,\n    Partial: (h) => h.commits,\n    Unavailable: () => [],\n  });",
      },
    ],
    guards: [
      {
        assertionId: "partial-range-no-conflict",
        caseId: "intent-history-partial",
        file: "test/review-intent-stage.test.ts",
        title:
          "201 commits are a partial history: a commit past the 200 read is no conflict",
      },
    ],
    id: "IG6",
    mutation: "a history cut off at the commit limit counts as the whole range",
    rule: "a partial sealed history never establishes that a named commit is outside the range",
  }),
  control({
    edits: [
      {
        file: "src/review/brief.ts",
        find: [
          "? IntentBrief.make(",
          "Struct.assign(brief, { inScope: [...brief.inScope, claim] })",
          ")",
        ].join("\n"),
        replace: "    ? brief",
      },
    ],
    guards: [
      {
        assertionId: "focus-beside-goal",
        caseId: "intent-focus-kept",
        file: "test/review-intent-stage.test.ts",
        title: "a focus beside a stated goal is kept as a stated area to cover",
      },
    ],
    id: "IG7",
    mutation: "a focus given beside a stated goal is dropped from the brief",
    rule: "the requester's focus reaches the frozen brief workers receive",
  }),
];
