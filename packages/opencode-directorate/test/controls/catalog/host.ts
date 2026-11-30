import { control } from "../control.ts";

export const host = [
  control({
    edits: [
      {
        file: "src/platform/host-record.ts",
        find: '  if (Option.isNone(quiet)) {\n    return { session, state: RunningState.make("running") };\n  }',
        replace:
          '  if (false) {\n    return { session, state: RunningState.make("running") };\n  }',
      },
    ],
    guards: [
      {
        file: "test/dispatch-settlement.property.test.ts",
        title:
          "generated traces: every saved run changes only with evidence that belongs to it, and settles once it has that evidence",
      },
    ],
    id: "P3b",
    mutation:
      "`activity` ignores the host's answer that the session still executes and classifies it from its times alone, as before the same-millisecond fix (061461c)",
    rule: "a turn that began in the millisecond two others ended is still running (plan §7 control 3, seed 20261127)",
  }),
];
