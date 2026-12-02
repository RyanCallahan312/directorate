import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";

import type { Project } from "typescript/unstable/sync";

import { withArchitectureProject } from "./architecture-graph.ts";
import { citationResolver } from "./ci/atlas-citations.ts";

const { dirname, join, relative } = path;

export const packageRoot = join(import.meta.dirname, "..");
export const sourceRoot = join(packageRoot, "src");

export const source = (file: string) =>
  readFileSync(join(sourceRoot, file), "utf-8");

export const substitute = (
  sourceText: string,
  before: string,
  after: string
) => {
  assert.equal(
    sourceText.split(before).length,
    2,
    `Expected one fixture anchor: ${before}`
  );

  return sourceText.replace(before, after);
};

export const withFixtures = <A>(
  overrides: Readonly<Record<string, string>>,
  run: (project: Project) => A
) => {
  const configPath = join(packageRoot, "tsconfig.json");

  const fixtures = Object.entries(overrides).map(
    ([file, text]) => [join(sourceRoot, file), text] as const
  );

  const newFiles = fixtures.flatMap(([file]) =>
    existsSync(file) ? [] : [relative(packageRoot, file)]
  );

  const input = new Map(
    fixtures.map(([file, text]) => [file.toLowerCase(), text])
  );

  const directories = new Set<string>();

  for (const [file] of fixtures) {
    let dir = dirname(file);

    while (dir.startsWith(sourceRoot)) {
      directories.add(dir.toLowerCase());
      dir = dirname(dir);
    }
  }

  if (newFiles.length > 0) {
    const config = readFileSync(configPath, "utf-8");
    input.set(
      configPath.toLowerCase(),
      config.replace("{", `{"files":${JSON.stringify(newFiles)},`)
    );
  }

  return withArchitectureProject(
    packageRoot,
    (project) => {
      for (const [file, text] of fixtures) {
        assert.equal(
          project.program.getSourceFile(file)?.text,
          text,
          `Fixture not loaded: ${file}`
        );
        assert.deepEqual(
          project.program.getSyntacticDiagnostics(file),
          [],
          file
        );
        assert.deepEqual(
          project.program.getSemanticDiagnostics(file),
          [],
          file
        );
      }

      return run(project);
    },
    {
      directoryExists: (name) =>
        directories.has(name.toLowerCase()) ? true : undefined,
      fileExists: (name) => (input.has(name.toLowerCase()) ? true : undefined),
      readFile: (name) => input.get(name.toLowerCase()),
    }
  );
};

export const importedFrom = (from: string, target: string) =>
  `./${relative(dirname(join(sourceRoot, from)), join(sourceRoot, target))}`;

const sealOperations = {
  "feature/dispatch/ownership-probe.ts": "withDispatches",
  "feature/report/ownership-probe.ts": "withProtocol",
  "seal/ownership-probe.ts": "withContainment",
  "workflow/review/custody.ts": "withCustody",
  "workflow/review/ship-link.ts": "withShip",
  "workflow/review/window.ts": "withWindow",
};

const useSealGroup = (op: string, receiver: string) =>
  `export const check${op} = (seal: ${receiver}, value: Parameters<${receiver}["${op}"]>[0]) => seal.${op}(value);`;

const sealImport = (file: string) =>
  `import type { Seal as ProofSeal } from "${importedFrom(file, "seal/record.ts")}";`;

export const sealFixtures = () => {
  const foreign = "workflow/review/ownership-probe.ts";

  const supported = Object.entries(sealOperations).map(([file, op]) => [
    file,
    `${existsSync(join(sourceRoot, file)) ? source(file) : ""}\n${sealImport(file)}\n${useSealGroup(op, "ProofSeal")}\n`,
  ]);

  return {
    ...Object.fromEntries(supported),
    [foreign]: `${sealImport(foreign)}
${Object.values(sealOperations)
  .map((op) => useSealGroup(op, "ProofSeal"))
  .join("\n")}
export const fake = (window: { withWindow: () => number }) => window.withWindow();
`,
  };
};

export const snapshotFixtures = () => {
  const selector = "workflow/review/machine/selectors.ts";
  const observer = "workflow/review/observer/machine/snapshot-probe.ts";
  const office = "workflow/ship/snapshot-probe.ts";
  const generic = "platform/snapshot-probe.ts";
  const station = "platform/station/route-snapshot-probe.ts";
  const stationSelectors = "platform/station/machine/selectors.ts";

  const readHeldSeal =
    '{ const { holding } = snapshot.context; return holding._tag === "Held" ? holding.seal : undefined; }';

  const ship = citationResolver(
    globSync("src/workflow/ship/**/*.ts", { cwd: packageRoot }),
    (file) => readFileSync(join(packageRoot, file), "utf-8")
  )("Source", "src/statecharts/31-ship-actor.mmd").find(({ anchor }) =>
    anchor.startsWith("export const shipMachine =")
  );

  assert.ok(ship, "The Ship chart must cite the actual machine declaration");

  const shipModule = ship.file.slice("src/".length);

  return {
    [station]: `import type { StationSnapshot } from "${importedFrom(station, stationSelectors)}";
export const raw = (snapshot: StationSnapshot) => snapshot.context;
`,
    [generic]: `import type { AnyStateMachine, SnapshotFrom } from "xstate"; import type { shipMachine } from "${importedFrom(generic, shipModule)}";
export const read = <S extends SnapshotFrom<typeof shipMachine>>(snapshot: S) => snapshot.context;
export const pick = <M extends AnyStateMachine, A>(snapshot: SnapshotFrom<M>, select: (value: SnapshotFrom<M>) => A) => select(snapshot);
`,
    [observer]: `import type { SnapshotFrom } from "xstate";
import type { reviewMachine } from "${importedFrom(observer, "workflow/review/machine/machine.ts")}";
import { reviewSeal } from "${importedFrom(observer, selector)}";
export const direct = (snapshot: SnapshotFrom<typeof reviewMachine>) => ${readHeldSeal};
export const delegated = (snapshot: SnapshotFrom<typeof reviewMachine>) => reviewSeal(snapshot);
`,
    [office]: `import { Effect } from "effect";
import type { SnapshotFrom } from "xstate";
import type { shipMachine } from "${importedFrom(office, shipModule)}";
import type { Plugin } from "@opencode/plugin";
type ShipSnapshot = SnapshotFrom<typeof shipMachine>;
export const accepted = (snapshot: ShipSnapshot) => snapshot.context.accepted;
export const destructure = (snapshot: ShipSnapshot) => { const { context } = snapshot; return context; };
export const usingMatches = (snapshot: ShipSnapshot) => snapshot.matches("live");
export const effectContext = Effect.context();
export const hostContext = (host: Plugin.Context, arg: Parameters<Plugin.Context["session"]["context"]>[0]) => host.session.context(arg);
export const fromParameter = ({ context }: ShipSnapshot) => context;
`,
    [selector]: `import type { SnapshotFrom as ProbeSnapshotFrom } from "xstate";
import type { reviewMachine as probeReviewMachine } from "${importedFrom(selector, "workflow/review/machine/machine.ts")}";
export const reviewSeal = (snapshot: ProbeSnapshotFrom<typeof probeReviewMachine>) => ${readHeldSeal};
${existsSync(join(sourceRoot, selector)) ? source(selector) : ""}
`,
  };
};
