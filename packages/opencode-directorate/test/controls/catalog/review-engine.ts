import { control } from "../control.ts";

const streamingGuard = {
  assertionId: "wait-surfaces-streamed-lead",
  caseId: "streaming-compliance",
  file: "test/plugin-review/streaming.test.ts",
  title:
    "iterate streams a broken-today card to Compliance, which verifies it while both discovery Auditors still run",
};

const changeMapGuard = (assertionId: string) => ({
  assertionId,
  caseId: "change-map-distill",
  file: "test/pure-seal/change-map.test.ts",
  title:
    "an 8,400-line map's clusters are distilled through bounded, timed stateless generations",
});

export const reviewEngine = [
  control({
    edits: [
      {
        file: "src/ledger/risk-gate.ts",
        find: "  iterate: true,\n  standard: false,",
        replace: "  iterate: false,\n  standard: false,",
      },
    ],
    guards: [streamingGuard],
    id: "ST1",
    mutation: "the iterate risk-budget gate stops streaming broken-today cards",
    rule: "in iterate, a broken-today card bound for verification reaches Compliance before discovery ends",
  }),
  control({
    edits: [
      {
        file: "src/dispatch/wait-summary.ts",
        find: "  streamedSince(start, seen.seal) ||\n",
        replace: "",
      },
    ],
    guards: [streamingGuard],
    id: "ST2",
    mutation:
      "directorate_wait wakes only when a run finishes, not on a streamed lead",
    rule: "a streamed lead wakes the Liaison's directorate_wait while discovery runs continue",
  }),
  control({
    edits: [
      {
        file: "src/report/gates.ts",
        find: "  !seal.queuesDriftAsDelta &&\n",
        replace: "",
      },
    ],
    guards: [
      {
        assertionId: "snapshot-drift-queues-delta",
        caseId: "iterate-snapshot-drift",
        file: "test/plugin-review/streaming.test.ts",
        title:
          "an edit after an iterate seal is the next delta: the filing proceeds without a drift hold and lists it for a re-check",
      },
    ],
    id: "ST3",
    mutation: "an iterate snapshot holds its filing on a concurrent edit",
    rule: "an iterate review files over an edit made after its snapshot was sealed and records it as the next delta",
  }),
  control({
    edits: [
      {
        file: "src/seal/map.ts",
        find: "    { concurrency: IO_CONCURRENCY }\n  );\n\n  return map.withClusters(clusters);",
        replace:
          '    { concurrency: "unbounded" }\n  );\n\n  return map.withClusters(clusters);',
      },
    ],
    guards: [changeMapGuard("generation-bounded")],
    id: "CM1",
    mutation: "every cluster's generation starts at once",
    rule: "Change Map distillation runs at most IO_CONCURRENCY stateless generations at a time",
  }),
  control({
    edits: [
      {
        file: "src/platform/host/adapter.ts",
        find: "            Effect.timeoutOption(GENERATION_TIMEOUT),\n",
        replace: "            Effect.map(Option.some),\n",
      },
    ],
    guards: [changeMapGuard("timeout-falls-back")],
    id: "CM2",
    mutation: "a stateless generation has no deadline",
    rule: "a generation past its deadline leaves its cluster's mechanical summary in place",
  }),
  control({
    edits: [
      {
        file: "src/seal/map.ts",
        find: "    .flatMap(([name, grouped]) =>",
        replace: "    .slice(1)\n    .flatMap(([name, grouped]) =>",
      },
    ],
    guards: [
      {
        assertionId: "every-file-accounted",
        caseId: "change-map-accounts",
        file: "test/pure-seal/change-map.test.ts",
        title:
          "the mechanical map of an 8,400-line seal accounts for every changed file in exactly one cluster",
      },
    ],
    id: "CM3",
    mutation: "one directory's files fall out of every cluster",
    rule: "the Change Map accounts for every changed file in exactly one cluster",
  }),
  control({
    edits: [
      {
        file: "src/dispatch/prep.ts",
        find: "                prefix: built.value.prefix,",
        replace: "                prefix: built.value.prefix + request.title,",
      },
    ],
    guards: [
      {
        assertionId: "fork-prefix-is-neutral-snapshot",
        caseId: "prep-fork-isolation",
        file: "test/dispatch-services/prep-fork.test.ts",
        title:
          "two forks of a review node, the second created while the first runs, both start with exactly the node's neutral prep prefix",
      },
    ],
    id: "PF1",
    mutation: "each fork's prefix ends with its own launch title",
    rule: "every specialist fork of a review node starts with the byte-identical neutral prep prefix",
  }),
  control({
    edits: [
      {
        file: "src/dispatch/prep.ts",
        find: "    if (!kept) {\n      yield* forks.remove(session);\n",
        replace: "    if (!kept) {\n",
      },
    ],
    guards: [
      {
        assertionId: "release-leaves-no-fork",
        caseId: "prep-release-cleanup",
        file: "test/dispatch-services/prep-fork.test.ts",
        title:
          "releasing a review mid-fork removes the pending fork and the unclaimed forks, and nothing a run claimed",
      },
    ],
    id: "PF2",
    mutation:
      "a fork that finishes after its review was released is turned away but left in place",
    rule: "a fork created while its review is released is removed as soon as it exists",
  }),
  control({
    edits: [
      {
        file: "src/dispatch/prep.ts",
        find: "      removeSource\n    );",
        replace: "      () => Effect.void\n    );",
      },
    ],
    guards: [
      {
        assertionId: "late-prep-removed",
        caseId: "prep-release-during-prepare",
        file: "test/dispatch-services/prep-fork.test.ts",
        title:
          "a review released while its first native prep session is being created removes that session once it exists, and no fork follows",
      },
    ],
    id: "PF4",
    mutation: "a prep session is not owned by its review's Scope",
    rule: "a prep session created while its review is released is removed as soon as it exists",
  }),
  control({
    edits: [
      {
        file: "src/dispatch/prep.ts",
        find: "          scope: Scope.fork(activation),",
        replace: "          scope: Scope.make(),",
      },
    ],
    guards: [
      {
        assertionId: "activation-removes-prep",
        caseId: "prep-activation-close",
        file: "test/dispatch-services/prep-fork.test.ts",
        title:
          "closing the activation before the review files removes its prep session and keeps the forks a run may have claimed",
      },
    ],
    id: "PF5",
    mutation: "a review's prep outlives the activation",
    rule: "the activation's Scope is the backstop of every review's prep sessions",
  }),
  control({
    edits: [
      {
        file: "src/review/epilogue.ts",
        find: "  yield* prep\n    .release(seal)",
        replace:
          "  yield* Effect.void.pipe(Effect.as(prep))\n    .pipe(Effect.asVoid)",
      },
    ],
    guards: [
      {
        assertionId: "report-releases-forks",
        caseId: "prep-fork-plugin",
        file: "test/plugin-review/prep-fork.test.ts",
        title:
          "a seeding host runs each fresh Auditor in a seeded child of the Liaison, and filing the review removes every fork no run claimed",
      },
    ],
    id: "PF3",
    mutation: "the filed review's epilogue leaves its prep and forks in place",
    rule: "the Review epilogue releases the prep session and every fork no run claimed",
  }),
];
