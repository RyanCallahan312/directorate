import { control } from "../control.ts";

export const reviewMachine = [
  control({
    edits: [
      {
        file: "src/workflow/review/actor.ts",
        find: '              after: { watch: { reenter: true, target: "overdue" } },\n',
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/review-actor.test.ts",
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
        file: "src/workflow/review/actor.ts",
        find: "        reconcile: input.owed || outstandingDispatches(seal).length > 0,",
        replace: "        reconcile: input.owed,",
      },
    ],
    guards: [
      {
        file: "test/review-rehydrate.test.ts",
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
        file: "test/ship-bounds.test.ts",
        title:
          "an attach whose seal names another ship pauses the restored ship with why, and leaves the seal as it is",
      },
    ],
    id: "I4",
    mutation:
      "the review's ship stamp overwrites the ship a seal already names",
    rule: "the ship stamp is idempotent: a seal that names a ship keeps it (integration lane)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/actor.ts",
        find: '                REFRESH: ({ context, event }) => ({\n                  context: admitRefresh(\n                    context,\n                    RefreshRequestSchema.make({\n                      call: event.call,\n                      requestId: event.requestId,\n                    })\n                  ),\n                  target: "refreshing",',
        replace:
          '                REFRESH: ({ context, event }) => ({\n                  context: admitRefresh(\n                    context,\n                    RefreshRequestSchema.make({\n                      call: event.call,\n                      requestId: event.requestId,\n                    })\n                  ),\n                  target: "transacting",',
      },
    ],
    guards: [
      {
        file: "test/review-filing.test.ts",
        title:
          "directorate_refresh runs in the review's `refreshing` state and re-pins the moved target once",
      },
    ],
    id: "N4",
    mutation:
      "an open review takes directorate_refresh into the generic door state `transacting` instead of its own `refreshing`",
    rule: "a refresh runs in the review's own `refreshing` state, with its own invoke (conformance audit N4; plan decision 4)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/actor.ts",
        find: '                REPORT: ({ context, event }) => ({\n                  context: admitFiling(\n                    context,\n                    ReportRequestSchema.make({\n                      call: event.call,\n                      prose: event.prose,\n                      requestId: event.requestId,\n                    })\n                  ),\n                  target: "filing",',
        replace:
          '                REPORT: ({ context, event }) => ({\n                  context: admitFiling(\n                    context,\n                    ReportRequestSchema.make({\n                      call: event.call,\n                      prose: event.prose,\n                      requestId: event.requestId,\n                    })\n                  ),\n                  target: "transacting",',
      },
    ],
    guards: [
      {
        file: "test/review-filing.test.ts",
        title:
          "directorate_report and an unattended filing are each taken straight into the review's `filing` state, never run as a generic door job",
      },
    ],
    id: "N4b",
    mutation:
      "an open review takes REPORT into the generic door state `transacting` instead of its own `filing`",
    rule: "directorate_report runs in the review's own `filing` state, with its own invoke (conformance audit N4; plan decision 4)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/actor.ts",
        find: '                AUTO_REPORT: ({ context, event }) => ({\n                  context: admitFiling(\n                    context,\n                    AutoReportRequestSchema.make({\n                      abandonedBy: event.abandonedBy,\n                      reason: event.reason,\n                      requestId: event.requestId,\n                    })\n                  ),\n                  target: "filing",',
        replace:
          '                AUTO_REPORT: ({ context, event }) => ({\n                  context: admitFiling(\n                    context,\n                    AutoReportRequestSchema.make({\n                      abandonedBy: event.abandonedBy,\n                      reason: event.reason,\n                      requestId: event.requestId,\n                    })\n                  ),\n                  target: "transacting",',
      },
    ],
    guards: [
      {
        file: "test/review-filing.test.ts",
        title:
          "directorate_report and an unattended filing are each taken straight into the review's `filing` state, never run as a generic door job",
      },
    ],
    id: "N4c",
    mutation:
      "an open review takes AUTO_REPORT into the generic door state `transacting` instead of its own `filing`",
    rule: "an unattended filing runs in the review's own `filing` state, with its own invoke (conformance audit N4; plan decision 4)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/actor.ts",
        find: "    RECONCILE: ({ context }) => ({\n      context: { ...context, due: { ...context.due, reconcile: true } },\n    }),\n",
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/machines-matrix.test.ts",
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
