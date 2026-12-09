import { control } from "../control.ts";

const streamingGuard = {
  assertionId: "wait-surfaces-streamed-lead",
  caseId: "streaming-compliance",
  file: "test/plugin-review/streaming.test.ts",
  title:
    "iterate streams a broken-today card to Compliance, which verifies it while both discovery Auditors still run",
};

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
];
