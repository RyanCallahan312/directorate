import { control } from "../control.ts";

export const host = [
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
        failure: "tools directorate_wait: duplicate registration",
        file: "test/surface.test.ts",
        title: "the host-facing surface matches test/stored/surface.json",
      },
    ],
    id: "S1",
    mutation:
      "the plugin registers `directorate_wait` with the host twice, the second registration replacing the first by name",
    rule: "independent registrations may be reordered but not duplicated; callback order is part of the surface when callbacks share a hook",
  }),
];
