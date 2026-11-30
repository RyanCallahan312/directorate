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
    [moved]: source(record)
      .replaceAll(/\bSeal\b/gu, "ReviewRecord")
      .replace('"directorate/ReviewRecord"', '"directorate/Seal"')
      .replaceAll(/\bContainment\b/gu, "CaptureFields"),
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
    [foreign]: `import type { ReviewRecord as ProofSeal } from "${importedFrom(foreign, moved)}";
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
`,
    [other]: `import type { Seal } from "./record.ts";
export const capture = (seal: Seal) => seal.withContainment({});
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

test("G4 fails closed when a field-group writer is renamed off the actual Seal", () => {
  const renamed = substitute(source(record), "  withShip(", "  replaceShip(");

  withFixtures({ [record]: renamed }, (project) => {
    const files = semanticFiles(project, sourceRoot);

    assert.throws(
      () => sealWrites(project, sourceRoot, files),
      /G4: directorate\/Seal is missing withShip/u
    );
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
