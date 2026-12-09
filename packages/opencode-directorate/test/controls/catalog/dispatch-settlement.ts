import { control } from "../control.ts";

const SETTLEMENT_TABLE = "test/pure-platform/dispatch-host-settlement.ts";

export const dispatchSettlement = [
  control({
    edits: [
      {
        file: "src/dispatch/wait.ts",
        find: "yield* Effect.raceFirst(followed, keepSettlingFromHost(latest)),",
        replace: "yield* followed,",
      },
    ],
    guards: [
      {
        assertionId: "lost-end-settles-at-entry",
        caseId: "host-settlement-entry",
        file: "test/dispatch-services/dispatch-wait.test.ts",
        title:
          "a child whose end never reached the review settles at directorate_wait's first look at the host, with the clock standing still",
      },
    ],
    id: "HS1",
    mutation: "directorate_wait follows the review without looking at the host",
    rule: "directorate_wait settles a run the host finished whose end the review never heard, at once and without waiting for the budget to move",
  }),
  control({
    edits: [
      {
        file: "src/dispatch/settlement.ts",
        find: "          !run.followUp &&\n          runsIn.get(run.session)?.length === 1",
        replace: "          true",
      },
    ],
    guards: [
      {
        assertionId: "follow-up-settles-from-its-own-events",
        caseId: "host-settles-follow-up",
        file: SETTLEMENT_TABLE,
        title: "settledFromHostEnds a delivered follow-up",
      },
      {
        assertionId: "shared-session-settles-from-its-own-events",
        caseId: "host-settles-shared-session",
        file: SETTLEMENT_TABLE,
        title: "settledFromHostEnds a run whose session an earlier run used",
      },
    ],
    id: "HS2",
    mutation:
      "the host settles follow-ups and runs that share their session like fresh runs",
    rule: "a continuation or a reused session settles only from its own events, never from the host's record of the session",
  }),
  control({
    edits: [
      {
        file: "src/dispatch/settlement.ts",
        find: "  end.parent === seal.ownerSession &&\n",
        replace: "",
      },
    ],
    guards: [
      {
        assertionId: "foreign-execution-is-not-its-run",
        caseId: "host-settles-foreign-parent",
        file: SETTLEMENT_TABLE,
        title: "settledFromHostEnds an execution under another session",
      },
    ],
    id: "HS3",
    mutation:
      "the host settles a run from a session that is not a child of the review's owner",
    rule: "a host record settles a run only when its session is a child of the review's owner",
  }),
  control({
    edits: [
      {
        file: "src/platform/host/records.ts",
        find: "DateTime.isLessThan(busy, idle)",
        replace: "DateTime.isLessThanOrEqualTo(busy, idle)",
      },
    ],
    guards: [
      {
        assertionId: "same-millisecond-is-no-end",
        caseId: "host-end-same-millisecond",
        file: SETTLEMENT_TABLE,
        title: "hostExecutionEnd an end in the millisecond of the last start",
      },
    ],
    id: "HS4",
    mutation:
      "a host end in the same millisecond as the last start counts as the session at rest",
    rule: "only an end strictly after the session's last start settles a run: a start may share the previous end's millisecond",
  }),
];
