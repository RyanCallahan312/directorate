import { control, regression } from "../control.ts";

export const reviewBinding = [
  control({
    edits: [
      {
        file: "src/workflow/review/binding/cancellation-latches.ts",
        find: "trip: (requestId: RequestId) =>\n      Deferred.succeed(latch(requestId), true).pipe(Effect.asVoid),",
        replace: "trip: (_requestId: RequestId) => Effect.void,",
      },
    ],
    guards: [
      {
        failure: "the prior review is not filed",
        file: "test/plugin-core/binding.test.ts",
        title:
          "a start whose caller cancels it before the new review commits changes nothing: the prior review stays, unfiled",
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
        file: "src/workflow/review/binding/effect/open.ts",
        find: "      const opened = yield* opening(input).pipe(\n        Effect.catch((error) => committedAnyway(input, began, error))\n      );",
        replace: "      const opened = yield* opening(input);",
      },
    ],
    guards: [
      {
        failure:
          "the committed change went on: the review it replaces is filed",
        file: "test/plugin-core/binding.test.ts",
        title:
          "a takeover that fails after it committed still finishes: the review it replaces is filed and the marker moves",
      },
    ],
    id: "L3",
    mutation:
      "`openOrTake` treats every failure as uncommitted, deleting the pending-binding intent even after the new review committed",
    rule: "a change that committed keeps its intent and goes on (Directive lead 3)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/binding.ts",
        find: "    if (intent.location !== undefined) {\n      return Effect.succeed(intent.location === hostLocationKey(location));\n    }",
        replace:
          "    if (intent.location !== undefined) {\n      return Effect.succeed(true);\n    }",
      },
    ],
    guards: [
      {
        failure: "B never took A's session's Binding",
        file: "test/plugin-core/binding.test.ts",
        title:
          "boot repairs only its own Location's pending-binding intents: another Location's stays for its own activation",
      },
    ],
    id: "A3",
    mutation:
      "boot takes every pending-binding intent that names a Location as its own",
    rule: "boot repairs only its own Location's binding intents (audit N3)",
  }),
  regression({
    edits: [
      {
        file: "src/workflow/review/binding/effect/recover.ts",
        find: "      if (!intent) {\n        const stale = yield* rehint(input.session).pipe(",
        replace:
          "      if (!intent) {\n        return cases.NoPendingBinding.make({});\n        const stale = yield* rehint(input.session).pipe(",
      },
    ],
    guards: [
      {
        failure: "the marker left on the reported review is cleared",
        file: "test/dispatch-services/binding-markers.test.ts",
        title:
          "a session's Binding coming up with no change pending rebuilds the session's hint from its marker, and clears a marker left on a reported review",
      },
    ],
    id: "B1",
    mutation:
      "a Binding's `recovering` with no intent pending returns at once: no hint is rebuilt, and a marker left on a reported review stays",
    rule: "a Binding with nothing pending rebuilds its session's hint and clears a stale marker (plan, Binding `recovering`; final audit ii-2)",
  }),
  control({
    edits: [
      {
        file: "src/records/reads.ts",
        find: `    const committed = yield* pending(id);

    const raw = committed
      ? committed.seal
      : yield* readRecord(id, file(id, "seal.json"), \`Cannot read seal \${id}\`);`,
        replace: `    const raw = yield* readRecord(id, file(id, "seal.json"), \`Cannot read seal \${id}\`);`,
      },
    ],
    guards: [
      {
        failure: "journal-only proposal must retire the prior review",
        file: "test/plugin-core/binding.test.ts",
        title:
          "Binding finishes a replacement whose proposal exists only in the pair journal",
      },
    ],
    id: "P03",
    mutation:
      "Records reads seal.json alone instead of taking the committed seal from the pair journal",
    rule: "Binding finishes a committed replacement even before its pair journal has been applied",
  }),
];
