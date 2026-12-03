import { control } from "../control.ts";

export const architecture = [
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: "    (id) => office.peekWith(id, writerPresent)",
        replace:
          '    (id) =>\n      office.peekWith(\n        id,\n        (snapshot) => snapshot.status === "active" && writerPresent(snapshot)\n      )',
      },
    ],
    guards: [
      {
        file: "test/architecture-semantic-snapshots.test.ts",
        title:
          "G3 rejects snapshot inspection outside the machine that owns it",
      },
    ],
    id: "G3",
    mutation:
      "the Review bureau reads a live writer snapshot's status itself instead of through `machine/selectors.ts`",
    rule: "only a machine's own directory inspects its actor snapshots (G3, Directorate review seal directorate-20261203152512-761bf1)",
  }),
  control({
    edits: [
      {
        file: "src/feature/report/report.ts",
        find: 'export { fileUnattended, issueDirective, registerReport } from "./filing.ts";',
        replace:
          'export { fileUnattended, issueDirective, registerReport } from "./filing.ts";\nexport const ledgerTools = "report";',
      },
    ],
    guards: [
      {
        file: "test/architecture.test.ts",
        title:
          "G8 resolves direct and transitive aliases before comparing boundary export names",
      },
    ],
    id: "G8",
    mutation:
      "the report slice entry exports a `ledgerTools` of its own, colliding with the ledger slice's export",
    rule: "no two boundary modules export different declarations under one name (G8, Directorate review seal directorate-20261203152512-761bf1)",
  }),
  control({
    edits: [
      {
        file: "src/rpc.ts",
        find: 'export { DirectorateRpc } from "./feature/settings/rpc.ts";',
        replace:
          'export type { SettingsView } from "./feature/settings/rpc.ts";',
      },
    ],
    guards: [
      {
        file: "test/architecture.test.ts",
        title: "each published source entry exports exactly its recorded names",
      },
    ],
    id: "E1",
    mutation:
      "the `./rpc` entry drops `DirectorateRpc` and exports the `SettingsView` type instead",
    rule: "a published entry exports exactly its recorded names, types included (Directorate review seal directorate-20261203152512-761bf1)",
  }),
];
