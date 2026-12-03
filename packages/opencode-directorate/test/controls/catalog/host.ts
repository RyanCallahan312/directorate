import { control } from "../control.ts";

export const host = [
  control({
    edits: [
      {
        file: "src/platform/host-record.ts",
        find: "    if (Option.isNone(quiet)) {",
        replace: "    if (false) {",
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
      "`readHostSessionActivity` ignores the host's answer that the session still executes and classifies it from its times alone, as before the same-millisecond fix (061461c)",
    rule: "a turn that began in the millisecond two others ended is still running (plan §7 control 3, seed 20261127)",
  }),
  control({
    edits: [
      {
        file: "src/index.ts",
        find: "    waitTool(tool);",
        replace: "    waitTool(tool);\n    waitTool(tool);",
      },
    ],
    guards: [
      {
        file: "test/surface.test.ts",
        title: "the host-facing surface matches test/stored/surface.json",
      },
    ],
    id: "S1",
    mutation:
      "the plugin registers `directorate_wait` with the host twice, the second registration replacing the first by name",
    rule: "the host-facing surface records every registration the plugin makes, in order: a repeated tool, command, or RPC registration is a surface change (Directorate self-review, seal directorate-20261203075540-e7b98c)",
  }),
];
