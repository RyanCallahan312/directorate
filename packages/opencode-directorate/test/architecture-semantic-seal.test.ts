import assert from "node:assert/strict";
import { test } from "node:test";

import { withArchitectureProject } from "./architecture-graph.ts";
import {
  importedFrom,
  packageRoot,
  source,
  sourceRoot,
  substitute,
  withFixtures,
} from "./architecture-semantic-fixtures.ts";
import { semanticFiles } from "./architecture-semantic-project.ts";
import { sealWrites } from "./architecture-semantic-seal.ts";

const record = "seal/record.ts";
const owner = "workflow/review/window.ts";

test("G4 rejects field-group writes or raw writer escapes outside their owners", () => {
  const rows = withArchitectureProject(packageRoot, (project) =>
    sealWrites(project, sourceRoot, semanticFiles(project, sourceRoot))
  );

  assert.deepEqual(
    rows.filter(({ allowed }) => !allowed),
    []
  );
});

test("G4 follows a relocated Seal and counts each raw writer acquisition once", () => {
  const moved = "seal/review-record.ts";
  const foreign = "workflow/review/writer-probe.ts";
  const other = "seal/not-containment.ts";

  const fixture = {
    [record]:
      'export { ReviewRecord as Seal, SealJson } from "./review-record.ts";\n',
    [moved]: substitute(
      source(record)
        .replaceAll(/\bSeal\b/gu, "ReviewRecord")
        .replace('"directorate/ReviewRecord"', '"directorate/Seal"')
        .replaceAll(/\bContainment\b/gu, "CaptureFields"),
      "  withWindow(window: Window) {",
      `  static withWindow() { return "not a writer"; }
  readonly withMetadata = "not a writer";
  withWindow = (window: Window) => {`
    ),
    [owner]: `${source(owner)}
export const keptLocal = (seal: Seal, window: Window) => {
  const {withWindow: replace} = seal;
  const alias = replace;
  return alias.apply(seal, [window]);
};
export const escaped = (seal: Seal): ((this: Seal, window: Window) => Seal) => seal.withWindow;
export const boundLocal = (seal: Seal, window: Window) => {
  const bound = seal.withWindow.bind(seal);
  return bound(window);
};
declare const ownedSeal: Seal;
const reexported = ownedSeal.withWindow;
export { reexported as exportedWriter };
`,
    [foreign]: `import { ReviewRecord as ProofSeal } from "${importedFrom(foreign, moved)}";
import { escaped } from "./window.ts";
type Value = Parameters<ProofSeal["withWindow"]>[0];
export const proof = (seal: ProofSeal, value: Value, key: "withWindow") => {
  const alias = seal.withWindow;
  const transferred = {withWindow: alias};
  alias.call(seal, value);
  transferred.withWindow.apply(seal, [value]);
  const {withWindow: setWin} = seal;
  setWin.call(seal, value);
  seal[key](value);
  seal["withWindow"].apply(seal, [value]);
  escaped(seal).call(seal, value);
  let assigned: ProofSeal["withWindow"];
  ({["withWindow"]: assigned} = seal);
  assigned.apply(seal, [value]);
  return typeof seal.withWindow;
};
export const unrelated = (lookalike: {withWindow: (value: Value) => ProofSeal}, value: Value) => {
  const {withWindow: alias} = lookalike;
  return [alias(value), lookalike.withWindow(value), lookalike["withWindow"](value)];
};
export class Lookalike {
  withAnotherGroup(seal: ProofSeal) { return seal; }
}
export const staticCall = () => ProofSeal.withWindow();
`,
    [other]: `import type { Seal } from "./record.ts";
export const capture = (seal: Seal) => seal.withContainment(seal.containment);
`,
  };

  const rows = withFixtures(fixture, (project) =>
    sealWrites(project, sourceRoot, semanticFiles(project, sourceRoot))
  );

  const callsIn = (file: string) =>
    rows
      .filter((row) => row.file === file)
      .map(({ line, allowed }) => `${line}:${allowed}`)
      .toSorted();

  const end = source(owner).split("\n").length;

  assert.deepEqual(callsIn(foreign), [
    "11:false",
    "12:false",
    "15:false",
    "5:false",
    "9:false",
  ]);
  assert.deepEqual(callsIn(other), ["2:false"]);
  assert.deepEqual(
    callsIn(owner).filter((row) => Number(row.split(":")[0]) > end),
    [
      `${end + 12}:false`,
      `${end + 2}:true`,
      `${end + 6}:false`,
      `${end + 8}:true`,
    ].toSorted()
  );
  assert.ok(
    rows.some(
      ({ file, allowed, operation }) =>
        file === "seal/coverage.ts" &&
        operation === "withContainment" &&
        allowed
    )
  );
});

test("G4 rejects missing and unregistered writers on the actual Seal", () => {
  const shipLink = "workflow/review/ship-link.ts";
  const foreign = "workflow/review/writer-probe.ts";

  const fixture = {
    [record]: substitute(
      `const group = "withArrowGroup";\n${source(record)}`,
      "  withShip(ship: ShipId) {",
      `  withAnotherGroup(children: readonly Dispatch[]) { return new Seal({ ...this, children }); }
  [group] = (children: readonly Dispatch[]) => new Seal({ ...this, children });
  replaceShip(ship: ShipId) {`
    ),
    [shipLink]: substitute(source(shipLink), ".withShip(", ".replaceShip("),
    [foreign]: `import type { Seal } from "${importedFrom(foreign, record)}";
export const write = (seal: Seal) => [seal.withAnotherGroup([]), seal.withArrowGroup([])];
`,
  };

  withFixtures(fixture, (project) => {
    const files = semanticFiles(project, sourceRoot);

    assert.throws(() => sealWrites(project, sourceRoot, files), {
      message: [
        "G4: directorate/Seal is missing withShip",
        "G4: directorate/Seal has unregistered writer withAnotherGroup",
        "G4: directorate/Seal has unregistered writer withArrowGroup",
      ].join("\n"),
    });
    assert.throws(
      () =>
        sealWrites(
          project,
          sourceRoot,
          files.filter(
            ({ source: file }) => !file.fileName.endsWith(`/${record}`)
          )
        ),
      /G4: expected one directorate\/Seal schema class, found 0/u
    );
  });
});
