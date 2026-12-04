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
          "a holding placed by one module copy outlives that copy's activation while another copy holds it: the heartbeat goes on, and the lease goes with the last copy's release",
      },
    ],
    id: "Z1",
    mutation:
      "any release of the shared holding vacates the lease, though another module copy's activation still holds it",
    rule: "the lease file is vacated only by the process's last release, across module copies (lease holding machine)",
  }),
  regression({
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
          "a module copy that found the shared holding just before its last user let it go cannot retain it: the lease is vacated only on the last release, and that copy places a fresh one",
      },
    ],
    id: "Q5",
    mutation:
      "`retain` reads only the holding machine's snapshot, which hears the last release only later, through its mailbox",
    rule: "the lease file is vacated only on the process's last release: no copy retains a holding its last user let go (acceptance audit defect 5)",
  }),
  regression({
    edits: [
      {
        file: "src/records/lease/machine/machine.ts",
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
];
