import { control } from "../control.ts";

export const packageContract = control({
  edits: [
    {
      file: "src/rpc.ts",
      find: 'export { DirectorateRpc } from "./feature/settings/rpc.ts";',
      replace: 'export type { SettingsView } from "./feature/settings/rpc.ts";',
    },
  ],
  guards: [
    {
      file: "test/package-contract.test.ts",
      title: "each published source entry exports exactly its recorded names",
    },
  ],
  id: "E1",
  mutation:
    "the `./rpc` entry drops `DirectorateRpc` and exports the `SettingsView` type instead",
  rule: "a published entry exports exactly its recorded names, types included (Directorate review seal directorate-20261203152512-761bf1)",
});
