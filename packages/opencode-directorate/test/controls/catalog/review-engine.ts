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
    "an 8,400-line seal maps every file into one risk-ranked cluster and distills the clusters through bounded, timed stateless generations",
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
        find: "            Effect.timeoutOption(GENERATION_TIMEOUT),\n            Effect.map(Option.flatten),\n",
        replace:
          "            Effect.map(Option.some),\n            Effect.map(Option.flatten),\n",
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
    guards: [changeMapGuard("every-file-accounted")],
    id: "CM3",
    mutation: "one directory's files fall out of every cluster",
    rule: "the Change Map accounts for every changed file in exactly one cluster",
  }),
  control({
    edits: [
      {
        file: "src/dispatch/prep.ts",
        find: "                prefix: state.snapshot.prefix,",
        replace:
          "                prefix: state.snapshot.prefix + request.title,",
      },
    ],
    guards: [
      {
        assertionId: "fork-prefix-is-neutral-snapshot",
        caseId: "prep-fork-isolation",
        file: "test/dispatch-services/prep-fork.test.ts",
        title:
          "Fork 2, created while Fork 1 records a candidate, starts with exactly the node's neutral prep prefix and no ledger entry",
      },
    ],
    id: "PF1",
    mutation: "each fork's prefix ends with its own launch title",
    rule: "every specialist fork of a review node starts with the byte-identical neutral prep snapshot",
  }),
  control({
    edits: [
      {
        file: "src/dispatch/prep.ts",
        find: "        yield* Ref.update(released, HashSet.add(seal.id));\n",
        replace: "",
      },
    ],
    guards: [
      {
        assertionId: "release-leaves-no-fork",
        caseId: "prep-release-cleanup",
        file: "test/dispatch-services/prep-fork.test.ts",
        title:
          "releasing a review mid-fork removes the pending fork, the unclaimed forks, and nothing a run claimed; aborting a fork removes what it created",
      },
    ],
    id: "PF2",
    mutation:
      "release forgets the review, so a fork still being created is adopted afterwards",
    rule: "a fork created while its review is released is removed as soon as it exists",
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
