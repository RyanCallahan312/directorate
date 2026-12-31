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
        assertionId: "standby-settings-write-refused",
        caseId: "standby-settings-rpc",
        file: "test/plugin-lifecycle/settings-standby.test.ts",
        title:
          "a standby server's settings RPC refuses to read or write, naming the lease holder, and leaves the file untouched",
      },
    ],
    id: "D5",
    mutation: "the settings RPC runs its methods without passing the Gate",
    rule: "a standby server's settings RPC is refused: a legacy server still holds the root lease (Directive 5)",
  }),
  control({
    edits: [
      {
        file: "src/settings/store.ts",
        find: "disk.wait(key).pipe(",
        replace: "Effect.void.pipe(",
      },
    ],
    guards: [
      {
        failure: "Save finished before observing the disk claim",
        file: "test/records-store/settings-store.test.ts",
        title:
          "a settings save waits for a disk claim and checks the snapshot after release",
      },
    ],
    id: "D6",
    mutation: "the settings save only takes its in-process permit",
    rule: "saves to one settings file take turns across processes (Directive 6)",
  }),
];
