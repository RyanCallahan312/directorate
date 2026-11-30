// The atlas's citations cannot rot silently: every `%% Source:` and `%% Tests:` citation names a line range and an
// anchor, text that must occur inside that range (a symbol, a state key, or a fragment of a test's title). A refactor
// that moves the cited code fails here, naming the line the anchor is on now, instead of leaving the chart pointing at
// unrelated code. `src/statecharts/build.py` applies the same rule as it renders the atlas; this check needs no Python.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const atlas = fileURLToPath(new URL("../src/statecharts", import.meta.url));

/** Where each field's paths are relative to, as `build.py` resolves them. */
const FOLDERS = { Source: "..", Tests: "../../test" } as const;

/** One citation: `path#L10-L40@anchor`, or `path#L10-L40@"an anchor with spaces"`. */
const CITATION =
  /(?<path>[^\s#@"]+)#L(?<start>\d+)-L(?<end>\d+)@(?:"(?<quoted>[^"]+)"|(?<bare>[^\s"]+))/gu;

const FIELD = /^\s*%% (?<field>Source|Tests): (?<entries>.+)$/gmu;

/** Why each citation in `entries` (one field of `chart`) does not hold, read against `read`; empty when all do. */
const problems = (
  chart: string,
  folder: string,
  entries: string,
  read: (file: string) => string | undefined
) => {
  const found = [...entries.matchAll(CITATION)];
  const rest = entries.replaceAll(CITATION, "").trim();

  const malformed =
    rest.length > 0 || found.length === 0
      ? [
          `${chart}: not a citation (want path#L10-L40@anchor): ${rest || entries}`,
        ]
      : [];

  return [
    ...malformed,
    ...found.flatMap(({ groups }) => {
      const file = groups?.path ?? "";
      const start = Number(groups?.start);
      const end = Number(groups?.end);
      const anchor = groups?.quoted ?? groups?.bare ?? "";
      const cited = `${file}#L${start}-L${end}`;
      const text = read(path.join(folder, file));

      if (text === undefined) {
        return [`${chart}: ${cited}: no such file`];
      }

      // As Python's splitlines counts them: a final newline ends the last line, it does not start another.
      const lines = text.replace(/\n$/u, "").split("\n");

      if (!(start > 0 && start <= end && end <= lines.length)) {
        return [
          `${chart}: ${cited} is outside the file (${lines.length} lines)`,
        ];
      }

      if (lines.slice(start - 1, end).some((line) => line.includes(anchor))) {
        return [];
      }

      const now = lines.flatMap((line, i) =>
        line.includes(anchor) ? [i + 1] : []
      );

      return [
        `${chart}: ${cited} does not contain its anchor ${JSON.stringify(anchor)}: ${
          now.length > 0
            ? `it is on line ${now.join(", ")} now`
            : "it is nowhere in the file"
        }`,
      ];
    }),
  ];
};

/** Why each citation of the chart `source` (named `chart`) does not hold. */
const chartProblems = (
  chart: string,
  source: string,
  read: (file: string) => string | undefined
) => {
  const fields = [...source.matchAll(FIELD)];

  const missing = Object.keys(FOLDERS).flatMap((field) =>
    fields.some(({ groups }) => groups?.field === field)
      ? []
      : [`${chart}: no %% ${field}: line`]
  );

  return [
    ...missing,
    ...fields.flatMap(({ groups }) =>
      problems(
        chart,
        groups?.field === "Tests" ? FOLDERS.Tests : FOLDERS.Source,
        groups?.entries ?? "",
        read
      )
    ),
  ];
};

/** A file under the atlas, or none if it is not there. */
const readUnder = (file: string) => {
  const at = path.join(atlas, file);

  return existsSync(at) ? readFileSync(at, "utf-8") : undefined;
};

test("a citation holds only while its anchor is inside its range, and says where the anchor went", () => {
  const files = new Map([
    ["../a.ts", "const one = 1;\nconst two = 2;\nconst three = 3;\n"],
    [
      "../../test/a.test.ts",
      'test("a title that names the rule", () => {});\n',
    ],
  ]);

  const read = (file: string) => files.get(path.normalize(file));

  const chart = (source: string, tests: string) =>
    chartProblems("c.mmd", `%% Source: ${source}\n%% Tests: ${tests}`, read);

  const tests = 'a.test.ts#L1-L1@"names the rule"';

  assert.deepEqual(chart("a.ts#L2-L3@two", tests), []);
  assert.deepEqual(chart("a.ts#L1-L1@three", tests), [
    'c.mmd: a.ts#L1-L1 does not contain its anchor "three": it is on line 3 now',
  ]);
  assert.deepEqual(chart("a.ts#L1-L2@four", tests), [
    'c.mmd: a.ts#L1-L2 does not contain its anchor "four": it is nowhere in the file',
  ]);
  assert.deepEqual(chart("a.ts#L1-L9@one", tests), [
    "c.mmd: a.ts#L1-L9 is outside the file (3 lines)",
  ]);
  assert.deepEqual(chart("a.ts#L1-L2", tests), [
    "c.mmd: not a citation (want path#L10-L40@anchor): a.ts#L1-L2",
  ]);
  assert.deepEqual(chart("b.ts#L1-L1@one", tests), [
    "c.mmd: b.ts#L1-L1: no such file",
  ]);
  assert.deepEqual(chart("a.ts#L1-L1@one", 'a.test.ts#L1-L1@"no such title"'), [
    'c.mmd: a.test.ts#L1-L1 does not contain its anchor "no such title": it is nowhere in the file',
  ]);
});

test("every citation in the atlas names a range that still holds its anchor", () => {
  const charts = readdirSync(atlas).filter((file) =>
    /^\d\d-.+\.mmd$/u.test(file)
  );

  assert.ok(charts.length > 0, "the atlas has charts");
  assert.deepEqual(
    charts.flatMap((chart) =>
      chartProblems(chart, readUnder(chart) ?? "", readUnder)
    ),
    []
  );
});
