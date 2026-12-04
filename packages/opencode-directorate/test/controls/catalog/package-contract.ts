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
      failure: "[E1] @rc312/opencode-directorate/rpc",
      file: "test/package-contract.test.ts",
      title: "published entries provide their required runtime exports",
    },
  ],
  id: "E1",
  mutation:
    "the `./rpc` entry drops `DirectorateRpc` and exports the `SettingsView` type instead",
  rule: "clients can import the DirectorateRpc runtime value from ./rpc (Directorate review seal directorate-20261203152512-761bf1)",
});
