import { control, regression } from "../control.ts";

export const records = [
  control({
    edits: [
      {
        file: "src/records/lease/holding.ts",
        find: "    if (retainedUsers > 0) {\n      return false;\n    }",
        replace: "    if (false) {\n      return false;\n    }",
      },
    ],
    guards: [
      {
        failure: "never vacated",
        file: "test/records-lease.test.ts",
        title:
          "a holding placed by one activation outlives that activation while another holds it: the heartbeat goes on, and the lease goes with the last activation's release",
      },
    ],
    id: "Z1",
    mutation:
      "any release of the shared holding vacates the lease, though another activation still holds it",
    rule: "the lease file is vacated only by the process's last release, across activations (lease holding machine)",
  }),
  control({
    edits: [
      {
        file: "src/records/lease/holding.ts",
        find: "      if (retainsFenced || !holdingAcceptsUsers(actor.getSnapshot())) {",
        replace: "      if (!holdingAcceptsUsers(actor.getSnapshot())) {",
      },
    ],
    guards: [
      {
        failure:
          "a holding its last user let go is not retained: its lease is being vacated",
        file: "test/records-lease.test.ts",
        title:
          "an activation that found the shared holding just before its last user let it go cannot retain it: the lease is vacated only on the last release, and that activation places a fresh one",
      },
    ],
    id: "Q5",
    mutation:
      "`retain` reads only the holding machine's snapshot, which hears the last release only later, through its mailbox",
    rule: "the lease file is vacated only on the process's last release: no activation retains a holding its last user let go (acceptance audit defect 5)",
  }),
  regression({
    edits: [
      {
        file: "src/records/lease/machine.ts",
        find: "  delays: { heartbeat: () => Duration.toMillis(leaseBeatInterval) },",
        replace:
          "  delays: { heartbeat: () => 2 * Duration.toMillis(leaseBeatInterval) },",
      },
    ],
    guards: [
      {
        failure: "the first heartbeat is armed",
        file: "test/records-lease.test.ts",
        title:
          "a live holder's heartbeat keeps it; 90 s without one is reclaimed",
      },
    ],
    id: "Q8",
    mutation: "the holding beats every 30 seconds instead of every 15",
    rule: "a held lease is refreshed HEARTBEAT_MS (15 s) after each heartbeat, by the holding machine's own timer (acceptance audit, heartbeat)",
  }),
  control({
    edits: [
      {
        file: "src/records/reads.ts",
        find: "if (!opened.unchanged) {",
        replace: "if (false) {",
      },
    ],
    guards: [
      {
        assertionId: "mixed-generation-pair-refused",
        caseId: "open-retry-exhaustion",
        file: "test/records-store/records-journal.test.ts",
        title:
          "open fails with RecordChanged after 3 attempts when writes land between seal and ledger reads on every attempt",
      },
    ],
    id: "Z2",
    mutation:
      "`Records.open` returns the last attempt's mixed-generation pair when all retry attempts observe concurrent changes",
    rule: "`Records.open` fails with typed `RecordChanged` on retry exhaustion instead of returning a mixed-generation pair",
  }),
  control({
    edits: [
      {
        file: "src/records/reads.ts",
        find: "times: openAttempts - 1,",
        replace: "times: openAttempts + 2,",
      },
    ],
    guards: [
      {
        assertionId: "open-attempt-bound",
        caseId: "open-retry-exhaustion",
        file: "test/records-store/records-journal.test.ts",
        title:
          "open fails with RecordChanged after 3 attempts when writes land between seal and ledger reads on every attempt",
      },
    ],
    id: "Z2b",
    mutation: "`Records.open` retries past its 3-attempt bound",
    rule: "`Records.open` bounds loose-file read retries to 3 attempts",
  }),
  control({
    edits: [
      {
        file: "src/records/export-copy.ts",
        find: "return seal.reportedAt !== undefined;",
        replace: "return true;",
      },
    ],
    guards: [
      {
        assertionId: "uncommitted-report-excluded",
        caseId: "export-report-publication",
        file: "test/records-store/records-export.test.ts",
        title:
          "export includes report bytes only after the seal commits its Directive",
      },
    ],
    id: "Z3",
    mutation: "export copies report.md even when the seal is still open",
    rule: "the export ZIP exposes a Directive only after its seal commits the filing",
  }),
];
