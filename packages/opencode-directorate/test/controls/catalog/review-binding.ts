import { control } from "../control.ts";

export const reviewBinding = [
  control({
    edits: [
      {
        file: "src/workflow/review/binding/effects.ts",
        find: "trip: (requestId: RequestId) =>\n      Deferred.succeed(latch(requestId), true).pipe(Effect.asVoid),",
        replace: "trip: (_requestId: RequestId) => Effect.void,",
      },
    ],
    guards: [
      {
        failure: "the cancelled start cannot reach its precommit step",
        file: "test/controls/fixtures/boundaries.test.ts",
        title: "Binding cancellation prevents a guarded precommit step",
      },
    ],
    id: "L1",
    mutation:
      "the Binding cancellation port no longer signals START's cancellation latch",
    rule: "a start cancelled before its new review commits changes nothing (Directive lead 1)",
  }),
  control({
    edits: [
      {
        file: "src/records/reads.ts",
        find: "const seal = commit ? commit.seal : yield* readSeal(id);",
        replace: "const seal = yield* readSeal(id);",
      },
    ],
    guards: [
      {
        failure: "the committed seal is visible during recovery",
        file: "test/records-store/records-journal.test.ts",
        title:
          "a pair commit stopped at ledger.json reads as the new pair and is finished by the next single-file write",
      },
    ],
    id: "P03",
    mutation:
      "Records.open reads seal.json instead of using the committed seal from the pair journal",
    rule: "a seal committed in the pair journal is authoritative before the journal is applied",
  }),
];
