import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import pathUtil from "node:path";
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
import type { BaselineRow, Proof, Resolution } from "./ledger-check.ts";
import { commentRanges, extractComments } from "./ledger-source.ts";
import { baseline as baselineCommit } from "./ledger.ts";

const path = `${sourceRoot}/first.ts`;
const moved = `${sourceRoot}/moved.ts`;
const testPath = `${testRoot}/evidence.test.ts`;
const testImport = 'import { test } from "node:test";\n';
const retryTest = `test("retry stops when the owner moves", () => assert.equal(retry("lost"), false));`;

const one = <A>(items: A[]): A => {
  const [item] = items;

  assert.equal(items.length, 1);
  assert.ok(item);

  return item;
};

const protocolSections = (source: string) =>
  witnessesIn({ path: architecture, text: source });

test("the live source accounts for every comment in the pinned inventory", () => {
  execFileSync(process.execPath, [
    fileURLToPath(new URL("ledger.ts", import.meta.url)),
    "--check",
  ]);
});

test("the CLI round-trips scoped and move-stable proofs with one baseline blob batch", (t) => {
  const root = mkdtempSync(pathUtil.join(tmpdir(), "ledger-"));

  t.after(() => rmSync(root, { force: true, recursive: true }));

  const repository = fileURLToPath(new URL("../../", import.meta.url));
  const ledger = new URL("ledger.ts", import.meta.url).href;
  const manifestPath = "refactor/ledger/baseline.json";

  const resolutionPath = pathUtil.join(
    root,
    "refactor/ledger/resolutions/test.json"
  );

  const trace = pathUtil.join(root, "git.trace");
  const env = { ...process.env };

  delete env.NODE_TEST_CONTEXT;

  const exec = { cwd: root, encoding: "utf-8", env } as const;

  const run = (args: string[], traced = false) =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { runLedger } from ${JSON.stringify(ledger)}; runLedger(${JSON.stringify(args)}, ${JSON.stringify(root)});`,
      ],
      {
        ...exec,
        env: traced ? { ...env, GIT_TRACE: trace } : env,
      }
    );

  execFileSync(
    "git",
    ["clone", "--quiet", "--shared", "--no-checkout", repository, root],
    exec
  );
  execFileSync(
    "git",
    ["checkout", "--quiet", "--detach", baselineCommit],
    exec
  );
  mkdirSync(pathUtil.dirname(resolutionPath), { recursive: true });
  copyFileSync(
    pathUtil.join(repository, manifestPath),
    pathUtil.join(root, manifestPath)
  );

  const { rows }: { rows: BaselineRow[] } = JSON.parse(
    readFileSync(pathUtil.join(root, manifestPath), "utf-8")
  );

  const remove = (id: string) => {
    const row = one(rows.filter((candidate) => candidate.id === id));
    const file = pathUtil.join(root, row.path);
    const lines = readFileSync(file, "utf-8").split("\n");

    assert.equal(lines[row.line - 1]?.trim(), row.text);
    lines[row.line - 1] = "";
    writeFileSync(file, lines.join("\n"));

    return id;
  };

  const first = `${sourceRoot}/witness-first.ts`;
  const second = `${sourceRoot}/witness-second.ts`;

  const source = `import { Duration as D } from "effect";
export const newLedgerWitness = { grace: D.seconds(499).pipe(D.times(2)) };
`;

  const blackbox = `${testRoot}/blackbox/scenarios`;
  const nested = `${blackbox}/witness.test.ts`;
  const relocated = `${blackbox}/relocated.test.ts`;

  const nestedTest = `import assert from "node:assert/strict";
${testImport}test("owner changes", async (t) => {
  await t.test("retry only once", () => assert.equal([1].length, 1));
});
`;

  writeFileSync(pathUtil.join(root, first), source);
  writeFileSync(pathUtil.join(root, second), source);
  mkdirSync(pathUtil.join(root, blackbox), { recursive: true });
  writeFileSync(pathUtil.join(root, nested), nestedTest);

  const scoped = run(["--proof", "duration", second, "grace"]);
  const unscoped = run(["--proof", "property", nested, "retry only once"]);

  assert.equal(scoped.status, 0, scoped.stderr);
  assert.equal(unscoped.status, 0, unscoped.stderr);

  const scopedProof: Proof = JSON.parse(scoped.stdout);
  const unscopedProof: Proof = JSON.parse(unscoped.stdout);

  assert.equal(scopedProof.path, second);
  assert.deepEqual(Object.keys(unscopedProof).toSorted(), ["digest", "name"]);
  rmSync(pathUtil.join(root, nested));
  writeFileSync(pathUtil.join(root, relocated), `\n${nestedTest}`);
  assert.match(
    execFileSync(
      process.execPath,
      ["--test", "--test-reporter=tap", `${blackbox}/**/*.test.ts`],
      exec
    ),
    /# pass 2/u
  );

  const resolutions: Resolution[] = [
    {
      destination: "duration",
      id: remove("A1-785840548c83423c"),
      proof: scopedProof,
      reason: "Exercise a scoped code proof.",
    },
    {
      destination: "property",
      id: remove("A1-b4a42e007d7b924a"),
      proof: unscopedProof,
      reason: "Exercise rematching a nested test.",
    },
  ];

  writeFileSync(resolutionPath, JSON.stringify(resolutions));

  const checked = run(["--check"], true);

  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /\b2 resolved/u);

  const commands =
    readFileSync(trace, "utf-8").match(/built-in: git [^\n]*/gu) ?? [];

  assert.equal(commands.length, 2, commands.join("\n"));
  assert.match(commands.join("\n"), /git cat-file --batch -Z/u);
  assert.match(commands.join("\n"), /git ls-tree/u);

  rmSync(pathUtil.join(root, second));

  const invalid = run(["--check"]);

  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /expected one live duration witness.*found 0/u);
});

const baselineSource = `// Never retry after the owner moves.
const retry = (owner: string) => owner === "held";`;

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
  const other = baselineSource.replace("const retry", "const repeat");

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

test("duplicate rematching allows a unique retained file after editing its anchor, not a removed identity", () => {
  const retained = baselineSource.replace("const retry", "const repeat");

  const baseline = baselineRows([
    ...extractComments(path, baselineSource),
    ...extractComments(moved, retained),
  ]);

  const [removed] = baseline;

  assert.ok(removed);

  const accepted = new Set([removed.id]);
  const edited = retained.replaceAll("repeat", "reattempt");

  assert.deepEqual(
    checkComments(baseline, extractComments(moved, edited), accepted),
    []
  );

  for (const [file, source] of [
    [path, edited],
    [moved, baselineSource],
    [`${sourceRoot}/third.ts`, edited],
  ] as const) {
    const errors = checkComments(
      baseline,
      extractComments(file, source),
      accepted
    );

    assert.match(errors.join("\n"), /ambiguous/u);
  }
});

test("duplicates with the same path and anchor cannot be distinguished by line or count", () => {
  const longCopy = `{\n${baselineSource}\nconst more = [1, 2, 3, 4, 5, 6];\n}`;

  const baseline = baselineRows(
    extractComments(path, `${longCopy}\n${longCopy}`)
  );

  const [removed, retained] = baseline;

  assert.ok(removed && retained);
  assert.equal(removed.anchor, retained.anchor);
  assert.match(
    checkComments(
      baseline,
      extractComments(path, longCopy),
      new Set([removed.id])
    ).join("\n"),
    /ambiguous/u
  );

  const separate = baselineRows([
    ...extractComments(path, longCopy),
    ...extractComments(moved, longCopy),
  ]);

  const [first] = separate;

  assert.ok(first);
  assert.deepEqual(
    checkComments(
      separate,
      extractComments(moved, longCopy),
      new Set([first.id])
    ),
    []
  );
  assert.match(
    checkComments(
      separate,
      extractComments(`${sourceRoot}/third.ts`, longCopy),
      new Set([first.id])
    ).join("\n"),
    /ambiguous/u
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
  const text = `${testImport}${retryTest}`;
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
    `${testImport}// ${retryTest}`,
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

test("nested property witnesses have runnable node:test registrations and supported file paths", () => {
  const text = `import * as runner from "node:test";
runner.describe("retry", () => {
  runner.it("keeps owner stable", { skip: false }, async (ctx) => {
    await ctx.test("transfers only once", () => assert.equal(1, 1));
  });
});`;

  for (const file of [
    `${testRoot}/blackbox/scenarios/evidence.test.ts`,
    `${testRoot}/controls/evidence.test.ts`,
    `${testRoot}/ci/evidence.test.ts`,
    "tools/oxlint/directorate/rules/evidence.test.ts",
    "tools/refactor/fixtures/subdir/example.test.ts",
  ]) {
    assert.deepEqual(
      witnessesIn({ path: file, text }).map(({ name }) => name),
      ["keeps owner stable", "transfers only once"]
    );
  }

  assert.deepEqual(
    witnessesIn({ path: `${testRoot}/support/fake.test.ts`, text }),
    []
  );
  assert.deepEqual(
    witnessesIn({ path: `${testRoot}/blackbox/support.ts`, text }),
    []
  );

  for (const invalid of [
    `const test = () => null; ${retryTest}`,
    `import { test } from "other"; ${retryTest}`,
    `import type { test } from "node:test"; ${retryTest}`,
    `${testImport}test.prop("fake API", () => assert.fail());`,
    `${testImport}test("options only", { timeout: 10 });`,
    `${testImport}test("skip me", { skip: "reason" }, () => assert.fail());`,
    `${testImport}test("todo", (t) => t.todo());`,
    `${testImport}test.only("filtered out", () => assert.fail());`,
    `${testImport}test("generator isn't run", function* () { assert.fail(); });`,
    `${testImport}function uncalled() { ${retryTest} }`,
    `${testImport}if (false) { ${retryTest} }`,
    text.replace("runner.describe(", "runner.describe.skip("),
    text.replace("skip: false", "skip: true"),
  ]) {
    assert.deepEqual(
      witnessesIn({ path: testPath, text: invalid }),
      [],
      invalid
    );
  }

  for (const invalid of [
    text.replace("await ctx.test", "ctx.test"),
    text.replace("await ctx.test", "return; await ctx.test"),
  ]) {
    assert.equal(
      one(witnessesIn({ path: testPath, text: invalid })).name,
      "keeps owner stable"
    );
  }
});

test("Duration witnesses resolve aliases and both kinds of pipeline to Duration-returning imports", () => {
  const text = `import { Duration as D, Function as F, pipe } from "effect";
import * as Dur from "effect/Duration";
import * as Fn from "effect/Function";
import { seconds, minutes as mins, abs as f } from "effect/Duration";
import { pipe as flow } from "effect/Function";

const pause = D.seconds(1).pipe(D.abs).pipe(D.times(2));
const named = seconds(2);
const aliased = mins(4);
const free = pipe(D.seconds(30), f);
const barrel = F.pipe(Dur.seconds(2), Dur.abs);
const subpath = Fn.pipe(Dur.seconds(2), Dur.abs);
const chained = flow(D.seconds(30).pipe(D.abs), D.negate, Dur.max(D.zero));
const zero = Dur.zero;
const direct = D.times(D.seconds(1), 2);
const timing = {
  grace: Dur.seconds(30),
  wait: D.seconds(2).pipe(D.max(D.seconds(30))),
};
class Deadlines { idle = Dur.seconds(30); }
`;

  assert.deepEqual(
    witnessesIn({ path, text })
      .filter(({ kind }) => kind === "duration")
      .map(({ name }) => name),
    [
      "pause",
      "named",
      "aliased",
      "free",
      "barrel",
      "subpath",
      "chained",
      "zero",
      "direct",
      "grace",
      "wait",
      "idle",
    ]
  );
});

test("Duration witnesses reject shadowed bindings, non-Duration exports and unknown pipeline steps", () => {
  const text = `import { Duration as D, pipe } from "effect";
import { seconds, abs as f } from "effect/Duration";
import { Duration } from "./unrelated.ts";
import type * as Fake from "effect/Duration";

const fake = Duration.seconds(30);
const typeOnly = Fake.seconds(30);
const unrelated = config(D.seconds(3));
const number = D.toMillis(D.seconds(1));
const label = D.format(D.seconds(1));
const boolean = D.isDuration(D.seconds(1));
const maybe = D.fromInput("10 seconds");
const curried = D.times(2);
const wrongCallable = pipeline(D.seconds(3), f);
const wrongStep = D.seconds(3).pipe(() => "bad");
const wrongFreeStep = pipe(D.seconds(3), D.toMillis);
const wrongCurried = D.seconds(3).pipe(D.times);
const asserted = pipe(D.seconds(3), unknownTransform) as D.Duration;
function shadow(D, pipe, seconds, f) {
  const aliased = D.seconds(1);
  const named = seconds(2);
  const fakePipe = pipe(seconds(2), f);
}
function shadowPipe(pipe) {
  const fakePipe = pipe(D.seconds(3), f);
}
function shadowTransform(f) {
  const fakeStep = pipe(D.seconds(3), f);
}
function localDuration() {
  const Duration = { seconds: (n) => n };
  const fake = Duration.seconds(30);
}
`;

  assert.ok(witnessesIn({ path, text }).every(({ kind }) => kind === "code"));
});

test("control witnesses require the package helper, not a shadow or misleading ID", () => {
  const catalog = `${testRoot}/controls/catalog/example.ts`;

  const text = `import { control as defineControl } from "../control.ts";
import * as controls from "../control.ts";
import { control as wrong } from "./control.ts";
import type { control as typeOnly } from "../control.ts";

const named = defineControl({
  id: "REAL",
  rule: "Retry once.",
  mutation: "Retry twice.",
  edits: [{ file: "src/retry.ts", find: "once", replace: "twice" }],
  guards: [{ file: "test/retry.test.ts", title: "it retries once" }],
});
const namespaced = controls.control({
  id: "NAMESPACE",
  rule: "Retry once.",
  mutation: "Retry twice.",
  edits: [{ file: "src/retry.ts", find: "once", replace: "twice" }],
  guards: [{ file: "test/retry.test.ts", title: "it retries once" }],
});
const control = (x) => x;
control({ id: "FAKE" });
wrong({ id: "WRONG_MODULE" });
typeOnly({ id: "TYPE_ONLY" });
defineControl({ id: "OVERRIDDEN", id: "DUPLICATE" });
defineControl({ id: "SPREAD", ...named });
defineControl({ id: "COMPUTED", ["id"]: "ACTUAL" });
function shadow(defineControl) {
  defineControl({ id: "SHADOWED" });
}
`;

  assert.deepEqual(
    witnessesIn({ path: catalog, text }).map(({ name }) => name),
    ["REAL", "NAMESPACE"]
  );
  assert.deepEqual(witnessesIn({ path: catalog, text }, new Set(["FAKE"])), []);
});

test("path provenance disambiguates a collision without making baseline evidence new", () => {
  const baseline = baselineRows(extractComments(path, baselineSource));
  const { id } = one(baseline);

  const text = `import { Duration } from "effect";
const limits = { grace: Duration.seconds(1) };`;

  const copies = [path, moved].map((file) =>
    one(
      witnessesIn({ path: file, text }).filter(
        ({ kind }) => kind === "duration"
      )
    )
  );

  const { digest, name } = one(copies.filter((copy) => copy.path === moved));

  const unscoped: Resolution = {
    destination: "duration",
    id,
    proof: { digest, name },
    reason: "Named grace period.",
  };

  const scoped: Resolution = {
    ...unscoped,
    proof: { digest, name, path: moved },
  };

  assert.match(
    checkResolutions(baseline, [unscoped], copies, []).errors.join("\n"),
    /found 2/u
  );
  assert.deepEqual(checkResolutions(baseline, [scoped], copies, []).errors, []);
  assert.match(
    checkResolutions(
      baseline,
      [scoped],
      copies,
      copies.slice(0, 1)
    ).errors.join("\n"),
    /unchanged from sem-base/u
  );
  assert.throws(
    () =>
      decodeResolutions(
        JSON.stringify([
          {
            ...scoped,
            proof: { digest, name, path: `${sourceRoot}/../other.ts` },
          },
        ]),
        "lane.json"
      ),
    /invalid resolution/u
  );
});

test("protocol parents fingerprint their children but stop at an equal or outer heading", () => {
  const text =
    "## Ask DAG\n### Edges\nText\n```md\n```json\n# Not a section\n```\n### Gates\nMore\n## Next\nSeparate\n## Empty";

  const parent = (source: string) =>
    one(protocolSections(source).filter(({ name }) => name === "Ask DAG"));

  assert.deepEqual(
    protocolSections(text).map(({ name }) => name),
    ["Ask DAG", "Edges", "Gates", "Next"]
  );
  assert.notEqual(
    parent(text).digest,
    parent(text.replace("More", "Different")).digest
  );
  assert.equal(
    parent(text).digest,
    parent(text.replace("Separate", "Unrelated")).digest
  );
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
      text: `import { control } from "./control.ts";
control({ id: "retry-owner", rule: "Someone else holds the lock." });`,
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

  const existingControl = rows.find(
    ({ destination }) => destination === "regression"
  );

  assert.ok(existingControl);
  assert.match(
    checkResolutions(
      baseline,
      [existingControl],
      [control],
      [control]
    ).errors.join("\n"),
    /unchanged from sem-base/u
  );
  assert.deepEqual(
    checkResolutions(
      baseline,
      [{ ...existingControl, destination: "discard" }],
      [control],
      [control]
    ).errors,
    []
  );

  assert.throws(
    () => decodeResolutions(JSON.stringify(rows), "lane.json"),
    /invalid resolution/u
  );
});
