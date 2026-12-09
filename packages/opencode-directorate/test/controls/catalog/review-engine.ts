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
];
