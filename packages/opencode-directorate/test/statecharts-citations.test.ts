import assert from "node:assert/strict";
import { test } from "node:test";

import { citationResolver, readAtlasCitations } from "./ci/atlas-citations.ts";

const chart = "src/statecharts/example.mmd";

test("each repeated citation resolves in order, counting lines rather than occurrences", () => {
  const files = new Map([
    [
      chart,
      '%% Source: anAnchor\n%% Source: nextAnchor\n%% Tests: test("copied title"\n%% Tests: assert.ok(condition)\n',
    ],
    [
      "src/after-move.ts",
      "const anAnchor = 'anAnchor';\nconst nextAnchor = 1;\n",
    ],
    [
      "test/example.test.ts",
      'test("copied title", () => {\n  assert.ok(condition);\n});\n',
    ],
    ["test/controls/example.ts", 'const guard = "copied title";\n'],
  ]);

  const resolve = citationResolver(
    files.keys(),
    (file) => files.get(file) ?? ""
  );

  assert.deepEqual(resolve("Source", chart), [
    { anchor: "anAnchor", file: "src/after-move.ts", line: 1 },
    { anchor: "nextAnchor", file: "src/after-move.ts", line: 2 },
  ]);
  assert.deepEqual(resolve("Tests", chart), [
    { anchor: 'test("copied title"', file: "test/example.test.ts", line: 1 },
    { anchor: "assert.ok(condition)", file: "test/example.test.ts", line: 2 },
  ]);
});

test("stale, ambiguous, and former comment anchors fail even before a valid repeated field", () => {
  const files = new Map([
    [
      "src/one.ts",
      [
        "// former prose",
        "const live = /[/][*]/; /* inline note */",
        `const template = \`\${live} /* literal text */\`;`,
        "/**",
        " * block note",
        " */",
        "const duplicate = 1;",
        "const sameFile = 1;",
        "const different = sameFile;",
      ].join("\n"),
    ],
    ["src/other/nested.ts", "const duplicate = 2;\n"],
    ["test/example.test.ts", 'test("copied title", () => {});\n'],
    ["test/controls/example.ts", 'const guard = "copied title";\n'],
  ]);

  const resolve = citationResolver(
    files.keys(),
    (file) => files.get(file) ?? ""
  );

  for (const anchor of ["stale", "former prose", "inline note", "block note"]) {
    files.set(chart, `%% Source: ${anchor}\n%% Source: const live\n`);
    assert.throws(
      () => resolve("Source", chart),
      /must name exactly one line of code. Found none/u
    );
  }

  files.set(chart, "%% Source: const live\n%% Source: duplicate\n");
  assert.throws(
    () => resolve("Source", chart),
    /exactly one line.*src\/one\.ts:7, src\/other\/nested\.ts:1/u
  );

  files.set(chart, "%% Source: sameFile\n");
  assert.throws(
    () => resolve("Source", chart),
    /exactly one line.*src\/one\.ts:8, src\/one\.ts:9/u
  );

  files.set(chart, "%% Tests: copied title\n");
  assert.throws(
    () => resolve("Tests", chart),
    /exactly one line.*test\/controls\/example\.ts:1, test\/example\.test\.ts:1/u
  );

  files.set(chart, "%% Source: one.ts#L2-L2@live\n");
  assert.throws(() => resolve("Source", chart), /without a path or range/u);

  files.set(chart, "%% Source: literal text\n");
  assert.equal(resolve("Source", chart)[0]?.line, 3);
});

test("all ranked atlas charts cite unique lines of code and tests", () => {
  assert.ok(Object.keys(readAtlasCitations()).length >= 36);
});
