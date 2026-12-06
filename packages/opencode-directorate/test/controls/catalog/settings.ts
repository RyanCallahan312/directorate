import { control } from "../control.ts";

export const settings = [
  control({
    edits: [
      {
        file: "src/settings/configure.ts",
        find: "      gate.admit().pipe(\n        Effect.mapError((e) => reject(e, STANDBY)),",
        replace:
          "      Effect.void.pipe(\n        Effect.mapError((e) => reject(e, STANDBY)),",
      },
    ],
    guards: [
      {
        failure:
          "Missing expected rejection: a standby server's settings RPC refuses to save, naming the holder",
        file: "test/plugin-lifecycle/settings-standby.test.ts",
        title:
          "a standby server's settings RPC refuses to read or write, naming the lease holder, and leaves the file untouched",
      },
    ],
    id: "D5",
    mutation: "the settings RPC runs its methods without passing the Gate",
    rule: "a standby server's settings RPC is refused: one server writes the shared settings (Directive 5)",
  }),
  control({
    edits: [
      {
        file: "src/platform/permits.ts",
        find: "const table = permits;",
        replace:
          'const table = family === "settings" ? new Map<string, ReturnType<typeof makeEntry>>() : permits;',
      },
    ],
    guards: [
      {
        failure:
          "the second save is refused: the file changed since it was read",
        file: "test/records-store/settings-store.test.ts",
        title:
          "two activations saving one settings file from the same read take turns: one saves, the other is refused",
      },
    ],
    id: "D6",
    mutation:
      "the settings save permit is a per-activation keyed lock, not the process-wide one",
    rule: "saves to one settings file take turns process-wide (Directive 6)",
  }),
];
