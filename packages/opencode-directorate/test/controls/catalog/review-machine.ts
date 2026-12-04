import { control, regression } from "../control.ts";

export const reviewMachine = [
  control({
    edits: [
      {
        file: "src/workflow/review/machine/window.ts",
        find: '        after: { watch: { reenter: true, target: "overdue" } },\n',
        replace: "",
      },
    ],
    guards: [
      {
        failure: "filed on the next tick",
        file: "test/review-services/review-actor.test.ts",
        title:
          "a deadline filing that fails once is filed again on the review's next watch tick",
      },
    ],
    id: "D7",
    mutation:
      "the window's `overdue` state sets the filing owed once on entry and never re-arms",
    rule: "the deadline filing stays owed until the seal is reported (Directive 7)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/decision.ts",
        find: "      reconcile: input.owed || outstandingDispatches(seal).length > 0,",
        replace: "      reconcile: input.owed,",
      },
    ],
    guards: [
      {
        failure: "settled as it came up, not at its watch 30 seconds later",
        file: "test/review-services/review-rehydrate.test.ts",
        title:
          "a review brought up again settles a run whose ending was missed from the host's record at once, with the clock standing still",
      },
    ],
    id: "A8",
    mutation:
      "a rehydrated review with outstanding runs owes no reconcile until its 30-second watch",
    rule: "a review brought up again reconciles its outstanding runs at once (audit N8, R5)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/lifecycle.ts",
        find: "        seal.ship === undefined\n          ? { out: shipID, seal: shipped(seal, shipID) }",
        replace:
          "        true\n          ? { out: shipID, seal: shipped(seal, shipID) }",
      },
    ],
    guards: [
      {
        failure:
          "a stamp that names another ship never joins this ship's chain",
        file: "test/ship-lifecycle/ship-bounds.test.ts",
        title:
          "an attach whose seal names another ship pauses the restored ship with why, and leaves the seal as it is",
      },
    ],
    id: "I4",
    mutation:
      "the review's ship stamp overwrites the ship a seal already names",
    rule: "the ship stamp is idempotent: a seal that names a ship keeps it (integration lane)",
  }),
  regression({
    edits: [
      {
        file: "src/workflow/review/machine/machine.ts",
        find: "    RECONCILE: ({ context }) => ({\n      context: { ...context, due: { ...context.due, reconcile: true } },\n    }),\n",
        replace: "",
      },
    ],
    guards: [
      {
        failure:
          "every event the Review machine can be sent is handled, or exempted by a named rule, in each of its configurations",
        file: "test/machine-checks/machines-matrix.test.ts",
        title:
          "every event the Review machine can be sent is handled in every configuration it can be in, or cannot arrive there",
      },
    ],
    id: "M1",
    mutation:
      "the Review machine's root `RECONCILE` handler is removed: the event is dropped in every state",
    rule: "every event a live machine can be sent is handled in every configuration, or provably cannot arrive (the event × state matrix)",
  }),
];
