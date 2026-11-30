import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempDisposableSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { decodeOxlintOutput } from "../../packages/opencode-directorate/test/ci/oxlint-output.ts";
import { observeLintGates } from "./lint-gates.ts";

test("rejects invalid source counts and diagnostic locations", () => {
  const diagnostic = {
    code: "directorate(no-comment)",
    filename: "src/a.ts",
    message: "A comment",
  };

  assert.throws(
    () => decodeOxlintOutput({ diagnostics: [], number_of_files: -1 }),
    /number_of_files/u
  );
  assert.throws(
    () => decodeOxlintOutput({ diagnostics: [], number_of_files: 1.5 }),
    /number_of_files/u
  );

  for (const labels of [
    [],
    [{ span: { column: 1, line: 0 } }],
    [{ span: { column: Infinity, line: 1 } }],
  ]) {
    assert.throws(
      () =>
        decodeOxlintOutput({
          diagnostics: [{ ...diagnostic, labels }],
          number_of_files: 1,
        }),
      /labels/u
    );
  }
});

test("observes actual lint findings and clean files without changing the budget", () => {
  using fixture = mkdtempDisposableSync(
    path.join(tmpdir(), "directorate-lint-")
  );

  const project = fixture.path;
  const src = path.join(project, "packages/opencode-directorate/src");

  mkdirSync(src, { recursive: true });
  writeFileSync(path.join(project, "package.json"), '{"type":"module"}\n');
  symlinkSync(
    fileURLToPath(new URL("../../node_modules", import.meta.url)),
    path.join(project, "node_modules"),
    "dir"
  );

  writeFileSync(
    path.join(src, "clean.ts"),
    'export const text = "oxlint-disable does not make this a comment";\n'
  );
  writeFileSync(
    path.join(src, "mixed.ts"),
    [
      "// Move meaning out of this comment.",
      'export const policy = () => ({ target: "#observer.open" });',
      "export const WATCH_MS = 30_000;",
      "export const pending = new Map<RequestId, Envelope>();",
    ].join("\n")
  );

  for (const extension of ["cts", "mts", "tsx"]) {
    writeFileSync(
      path.join(src, `other.${extension}`),
      extension === "tsx"
        ? "// JSX comment fixture.\nexport const view = <main />;\n"
        : "// TypeScript module comment fixture.\nexport {};\n"
    );
  }

  const [clean, mixed, ...other] = observeLintGates(project);

  assert.equal(clean?.file, "src/clean.ts");
  assert.deepEqual(clean?.counts, { G1: 0, G2: 0, G6: 0, G7: 0 });
  assert.equal(mixed?.file, "src/mixed.ts");
  assert.deepEqual(mixed?.counts, { G1: 1, G2: 1, G6: 1, G7: 1 });
  assert.deepEqual(
    mixed?.findings.map(({ gate, line }) => [gate, line]),
    [
      ["G1", 1],
      ["G2", 2],
      ["G7", 3],
      ["G6", 4],
    ]
  );

  assert.deepEqual(
    other.map(({ file, counts }) => [file, counts.G1]),
    [
      ["src/other.cts", 1],
      ["src/other.mts", 1],
      ["src/other.tsx", 1],
    ]
  );

  writeFileSync(
    path.join(src, "suppressed.ts"),
    "/* oxlint-disable directorate/no-comment */\n"
  );
  assert.throws(
    () => observeLintGates(project),
    /remove the inline lint suppression/u
  );
});
