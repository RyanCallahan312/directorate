import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  architecture,
  baselineRows,
  checkComments,
  checkResolutions,
  decodeResolutions,
  matchesInventory,
  sourceRoot,
  testRoot,
  witnessesIn,
} from "./ledger-check.ts";
import type { Proof, Resolution } from "./ledger-check.ts";
import { commentRanges, extractComments } from "./ledger-source.ts";

const path = `${sourceRoot}/first.ts`;
const moved = `${sourceRoot}/moved.ts`;
const testPath = `${testRoot}/evidence.test.ts`;

test("the live source accounts for every comment in the pinned inventory", () => {
  execFileSync(process.execPath, [
    fileURLToPath(new URL("ledger.ts", import.meta.url)),
    "--check",
  ]);
});

const baselineSource = `// Never retry after the owner moves.
const retry = (owner: string) => owner === "held";`;

const one = <A>(items: A[]): A => {
  const [item] = items;

  assert.equal(items.length, 1);
  assert.ok(item);

  return item;
};

const proofFor = (name: string, text: string): Proof => {
  const { digest } = one(
    witnessesIn({ path: testPath, text }).filter(
      (witness) => witness.name === name
    )
  );

  return { digest, name };
};

test("comment ranges identify Babel trivia, not lookalikes, at UTF-16 offsets", () => {
  const text = [
    `const url = "😀 https://example.com/* not */"; // inline`,
    "// first",
    "// second",
    "",
    "/** jsdoc */",
    "const expression = /[//]/;",
    `const template = \`// raw \${ 1 /* interpolation */ }\`; // end`,
  ].join("\r\n");

  const expected = [
    "// inline",
    "// first",
    "// second",
    "/** jsdoc */",
    "/* interpolation */",
    "// end",
  ];

  assert.deepEqual(
    commentRanges(path, text),
    expected.map((comment) => ({
      end: text.indexOf(comment) + comment.length,
      start: text.indexOf(comment),
    }))
  );

  const blocks = extractComments(path, text);

  assert.deepEqual(
    blocks.map(({ line, endLine, text: block }) => [line, endLine, block]),
    [
      [1, 1, "// inline"],
      [2, 3, "// first\n// second"],
      [5, 5, "/** jsdoc */"],
      [7, 7, "/* interpolation */"],
      [7, 7, "// end"],
    ]
  );
});

test("only a neutral banner or an exact adjacent typed declaration clears automatically", () => {
  const text = `// ---------- helpers ----------

// count: number.
export const count: number = 5;

// retry: boolean. Only when the lock is held.
const retry: boolean = count > 2;

// value: string
// The host treats the value as a stable key.
const value: string = "stable";

// ---------- Never retry writes ----------
const next = value;

// missing: string
const missing: number = 0;`;

  assert.deepEqual(
    extractComments(path, text).map((block) => block.auto),
    ["banner", "restatement", null, null, null, null]
  );
});

test("inventory cannot drop rows; source moves preserve IDs without allowing new or missing comments", () => {
  const baseline = baselineRows(extractComments(path, baselineSource));
  const intact = JSON.stringify({ baseline: "fixed", rows: baseline });

  assert.ok(matchesInventory(intact, "fixed", baseline));
  assert.equal(
    matchesInventory(
      JSON.stringify({ baseline: "fixed", rows: [] }),
      "fixed",
      baseline
    ),
    false
  );
  assert.deepEqual(
    checkComments(
      baseline,
      extractComments(moved, `\n\n${baselineSource}`),
      new Set()
    ),
    []
  );
  assert.match(
    checkComments(baseline, [], new Set()).join("\n"),
    /unresolved comment missing/u
  );
  assert.match(
    checkComments(
      baseline,
      extractComments(path, `${baselineSource}\n// not in the baseline`),
      new Set()
    ).join("\n"),
    /new comment/u
  );
});

test("a resolution for one duplicate cannot erase a different unresolved copy", () => {
  const other = baselineSource.replaceAll("retry", "repeat");

  const baseline = baselineRows(
    extractComments(path, `${baselineSource}\n${other}`)
  );

  const [resolved] = baseline;

  assert.ok(resolved);

  const accepted = new Set([resolved.id]);

  assert.deepEqual(
    checkComments(baseline, extractComments(moved, other), accepted),
    []
  );
  assert.match(
    checkComments(
      baseline,
      extractComments(moved, baselineSource),
      accepted
    ).join("\n"),
    /unresolved comment missing/u
  );
});

test("moving and reindenting a block comment preserves its source identity", () => {
  const comment = "/** First line.\n * Second line.\n */";
  const rows = baselineRows(extractComments(path, comment));

  const indented = comment
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");

  assert.deepEqual(
    checkComments(rows, extractComments(moved, indented), new Set()),
    []
  );
  assert.match(
    checkComments(
      rows,
      extractComments(moved, indented.replace("Second", "Other")),
      new Set()
    ).join("\n"),
    /new comment/u
  );
});

test("a real new test preserves a deleted row across moves; stale, duplicate, and fake evidence fail", () => {
  const baseline = baselineRows(extractComments(path, baselineSource));
  const { id } = one(baseline);
  const name = "retry stops when the owner moves";
  const text = `test("${name}", () => assert.equal(retry("lost"), false));`;
  const original = witnessesIn({ path, text: baselineSource });

  const row: Resolution = {
    destination: "property",
    id,
    proof: proofFor(name, text),
    reason: "The retry boundary is asserted for a changed owner.",
  };

  const relocated = { path: `${testRoot}/moved.test.ts`, text: `\n  ${text}` };

  const valid = checkResolutions(
    baseline,
    [row],
    witnessesIn(relocated),
    original
  );

  assert.deepEqual(valid.errors, []);
  assert.deepEqual(checkComments(baseline, [], valid.accepted), []);
  assert.match(
    checkComments(
      baseline,
      extractComments(path, baselineSource),
      valid.accepted
    ).join("\n"),
    /unexpected comment/u
  );
  assert.match(
    checkResolutions(
      baseline,
      [row, row],
      witnessesIn(relocated),
      []
    ).errors.join("\n"),
    /duplicate resolution/u
  );
  assert.match(
    checkResolutions(
      baseline,
      [row],
      witnessesIn(relocated),
      witnessesIn({ path: testPath, text })
    ).errors.join("\n"),
    /unchanged from sem-base/u
  );

  for (const mutation of [
    `// ${text}`,
    `const fake = ${JSON.stringify(text)};`,
    text.replace("false", "true"),
    text.replace(`assert.equal(retry("lost"), false)`, "{}"),
  ]) {
    const invalid = checkResolutions(
      baseline,
      [row],
      witnessesIn({ path: testPath, text: mutation }),
      original
    );

    assert.match(invalid.errors.join("\n"), /found 0/u);
    assert.match(
      checkComments(baseline, [], invalid.accepted).join("\n"),
      /unresolved comment missing/u
    );
  }
});

test("a code witness excludes comments and whitespace; protocol and regression use actual destinations", () => {
  const baseline = baselineRows(extractComments(path, baselineSource));
  const { id } = one(baseline);

  const before = witnessesIn({
    path,
    text: `const retry = (owner: string) => /* only held */ owner === "held";`,
  });

  const after = witnessesIn({
    path: moved,
    text: '  const retry=(owner:string)=>owner==="held";',
  });

  assert.equal(one(before).digest, one(after).digest);

  const control = one(
    witnessesIn({
      path: `${testRoot}/controls/retry.ts`,
      text: `control({ id: "retry-owner", rule: "Someone else holds the lock." });`,
    })
  );

  const section = one(
    witnessesIn({
      path: architecture,
      text: "# Retry boundary\n\nThe owner stops the retry after moving.\n\n```\n# Not a section\n```\n",
    })
  );

  const rows: Resolution[] = [
    {
      destination: "protocol",
      id,
      proof: section,
      reason: "Protocol moved to the architecture.",
    },
    {
      destination: "regression",
      id,
      proof: control,
      reason: "Control records the regression.",
    },
  ];

  for (const row of rows) {
    assert.deepEqual(
      checkResolutions(baseline, [row], [control, section], []).errors,
      []
    );
    assert.equal(checkResolutions(baseline, [row], after, []).accepted.size, 0);
  }

  assert.throws(
    () => decodeResolutions(JSON.stringify(rows), "lane.json"),
    /invalid resolution/u
  );
});
