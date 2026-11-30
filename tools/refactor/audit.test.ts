import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { auditJson, auditProject, runAudit } from "./audit.ts";

const actor = [
  "/** 🧭 machine documentation */",
  "// ----------",
  "",
  "// first line",
  "// second line",
  "declare const Schema: any;",
  "declare function setupEffect(o: any): { createMachine: (o: any) => any };",
  "declare function createStateConfig(o: any): any;",
  "declare function createEffectLogic(o: any): any;",
  "declare const Context: { Service<S, T extends object>(): (name: string) => new () => T };",
  "type SmallSurface = { run: () => void };",
  "class Small extends Context.Service<Small, SmallSurface>()('small') {}",
  `type WideSurface = { ${Array.from({ length: 13 }, (_, i) => `op${i}: () => void;`).join(" ")} };`,
  "class Wide extends Context.Service<Wide, WideSurface>()('wide') {}",
  "type Deferred<T> = Promise<T>;",
  'export const Outcome = Schema.Literals(["ok", "no"]);',
  'const isOk = Schema.is(Outcome.pick(["ok"]));',
  'const onlyOnce = Schema.Literals(["one", "two"]);',
  'const isOne = Schema.is(onlyOnce.pick(["one"]));',
  'const notAPredicate = onlyOnce.pick(["two"]);',
  "const regex = /[/*]/; // trailing",
  `const template = \`// fake \${"/* fake */"} /* also fake */ \${1 /* interpolation */} end\`;`,
  'const url = "http://fake";',
  "String(/* no argument */);",
  "const status = { ready: Schema.Boolean, now: Schema.Finite, why: Schema.optional(Schema.String) };",
  "const ContextSchema = Schema.Struct({ ready: Schema.Boolean, now: Schema.Finite });",
  "export const fields = { ready: true, now: 0 } as { ready: boolean; now: number };",
  "type Fields = typeof fields;",
  "const CtxSchema = Schema.Struct({ pending: Schema.Boolean } satisfies { pending: any });",
  "const setup = setupEffect({ schemas: { context: CtxSchema } });",
  "const one = setup.createMachine({ states: {",
  '  waiting: { tags: ["busy"], always: { target: "running" } },',
  '  running: { tags: [/* trivia */ "busy",], always: { ["target"]: "running" } },',
  '  done: { tags: ["other"], always: { target: "done" } },',
  "} });",
  'const region = createStateConfig({ always: () => ({ target: "inside" }) });',
  'const policy = (now: number, id: string) => ({ target: "outside", id, now }) as const;',
  'const stringOnly = "target:";',
  "const same = Schema.Struct({ ready: Schema.Boolean, now: Schema.Finite, });",
  "const big = new Map<string, Deferred<boolean>>();",
  "const make = () => {",
  "  const jobs = new Set<string>();",
  '  if (globalThis) jobs.add("job");',
  '  return () => jobs.delete("job");',
  "};",
  "let counter = 0;",
  "const logic = createEffectLogic({ run: (n: number) => n > 0 ? ++counter : n });",
  "const outsideBranch = (n: number) => n > 3 ? 1 : 0;",
  "const finished = () => true;",
  "export class Seal { withWindow() { return this; } }",
  "class Other { withWindow() { return this; } }",
  "const updated = new Seal().withWindow();",
  "const notSeal = new Other().withWindow();",
  "declare const office: { ask: () => Promise<void> };",
  "const awaited = async () => await office.ask();",
  "const wrapped = async () => await Promise.resolve(office.ask());",
  "const large = () => {",
  ...Array.from({ length: 61 }, () => "  String(1);"),
  "};",
  ...Array.from({ length: 300 }, () => ""),
  "",
].join("\n");

// A typed schema stub keeps declaration origins visible through TypeScript's mapped types.
const context = [
  "declare const Schema: { Boolean: boolean; Struct<T>(fields: T): { Type: T } };",
  "declare function setupEffect(o: any): { createMachine: (o: any) => any };",
  "const Ctx = Schema.Struct({ active: Schema.Boolean });",
  "export type Fields = typeof Ctx.Type;",
  "export const machine = setupEffect({ schemas: { context: Ctx } }).createMachine({",
  "  states: { one: { always: (context: Fields) => context.active ? {} : {} } },",
  "});",
].join("\n");

const consumer = [
  'import { Outcome } from "./actor.ts";',
  'import type { Fields } from "./context.ts";',
  "declare const Schema: any;",
  'const isNo = Schema.is(Outcome.pick(["no"]));',
  "const finished = (snapshot: { context: Fields }) => snapshot.context.active;",
  "const unrelated = ({ active }: { active: boolean }) => active;",
  "const readBinding = ({ active: value }: Fields) => value;",
].join("\n");

const fixtureReport = (directory: string, order: readonly string[]) =>
  auditProject(directory, path.join(directory, "tsconfig.json"), order);

test("extracts exact comment blocks, without matching strings, regex or templates", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "directorate-audit-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  writeFileSync(path.join(directory, "tsconfig.json"), "{}");
  writeFileSync(path.join(directory, "actor.ts"), actor);

  const [report] = fixtureReport(directory, ["actor.ts"]).files;
  assert.ok(report);
  assert.equal(report.metrics.commentBlocks, 7);
  assert.deepEqual(
    report.comments.map(({ body }) => body),
    [
      "/** 🧭 machine documentation */",
      "// ----------",
      "// first line\n// second line",
      "// trailing",
      "/* interpolation */",
      "/* no argument */",
      "/* trivia */",
    ]
  );
  assert.equal(report.comments[0]?.kind, "jsdoc");
  assert.equal(report.comments[1]?.banner, true);
  assert.equal(report.comments[2]?.at, "4:1-5:15");

  for (const { body, offsets } of report.comments) {
    assert.equal(actor.slice(...offsets), body);
  }
});

type FileReport = ReturnType<typeof fixtureReport>["files"][number];

const assertContextReaders = ({ findings }: FileReport) => {
  const fields = findings.A2?.[0]?.details?.fields;
  assert.equal(fields?.[0]?.schema, "active: Schema.Boolean");
  assert.deepEqual(
    fields?.[0]?.readers.map(({ evidence, state }) => [evidence, state]),
    [
      ["snapshot.context.active", undefined],
      ["active: value", undefined],
      ["context.active", "machine.one"],
    ]
  );
};

const assertPrimitiveAndSizes = ({ findings }: FileReport) => {
  assert.deepEqual(
    findings.A3?.map(({ evidence }) => evidence),
    ['target: "outside"']
  );

  const primitive = findings.A4?.map(({ evidence }) => evidence) ?? [];
  assert.ok(primitive.includes("why: Schema.String"));
  assert.ok(primitive.includes("now: number"));
  assert.ok(!primitive.some((evidence) => evidence.includes("Boolean")));

  const size = new Map(
    findings.A6?.map(({ details, evidence }) => [evidence, details])
  );

  assert.ok(size.has("L1: module"));
  assert.ok(size.has("L2: large"));
  assert.ok(size.has("L3: one inline state literals"));
  assert.equal(size.get("L4: Small")?.overLimit, false);
  assert.equal(size.get("L4: Wide")?.memberCount, 13);
};

const assertRepetition = (
  { findings }: FileReport,
  consumerReport: FileReport
) => {
  const localFinished = findings.A7?.find(({ details }) => details?.group);

  const importedFinished = consumerReport.findings.A7?.find(
    ({ details }) => details?.group
  );

  assert.ok(localFinished?.details?.group);
  assert.equal(localFinished.details.group, importedFinished?.details?.group);
  assert.equal(
    findings.A8?.filter(({ evidence }) =>
      evidence.startsWith("Schema.Struct({ ready:")
    ).length,
    2
  );
  assert.equal(findings.A9?.length, 1);
  assert.equal(
    consumerReport.findings.A9?.[0]?.details?.literals,
    findings.A9?.[0]?.details?.literals
  );
  assert.deepEqual(
    findings.A10?.[0]?.details?.siblings?.map(({ state }) => state),
    ["waiting", "running"]
  );
  assert.equal(findings.A10?.length, 1);
};

const assertControlSites = ({ findings }: FileReport) => {
  const jobs = findings.A5?.find(({ evidence }) =>
    evidence.startsWith("jobs =")
  );

  assert.equal(jobs?.details?.keyOrMemberType, "string");
  assert.deepEqual(
    jobs?.details?.references?.map(({ nestedFunction, use }) => [
      use,
      nestedFunction,
    ]),
    [
      ["add", undefined],
      ["delete", true],
    ]
  );
  assert.deepEqual(
    findings.A11?.map(({ evidence }) => evidence),
    [
      "Deferred map: big",
      "globalThis reference: globalThis",
      "increment/decrement: ++counter",
    ]
  );
  assert.deepEqual(
    findings.A12?.map(({ evidence }) => evidence),
    ["make: globalThis", "logic: n > 0"]
  );
  assert.equal(
    findings.A13?.filter(({ details }) => details?.sealMethod).length,
    1
  );
  assert.ok(
    findings.A13?.some(
      ({ details, evidence }) =>
        evidence === "call: office.ask" && details?.syntax === "AwaitExpression"
    )
  );
  assert.ok(
    findings.A13?.some(
      ({ details }) =>
        details?.syntax ===
        "AwaitExpression via Promise.resolve argument/receiver"
    )
  );
};

test("reports each mechanical cue and rejects nearby lookalikes", async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "directorate-audit-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  writeFileSync(
    path.join(directory, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        allowImportingTsExtensions: true,
        module: "nodenext",
        noEmit: true,
        strict: true,
      },
    })
  );
  writeFileSync(path.join(directory, "actor.ts"), actor);
  writeFileSync(path.join(directory, "context.ts"), context);
  writeFileSync(path.join(directory, "consumer.ts"), consumer);

  const report = fixtureReport(directory, [
    "context.ts",
    "actor.ts",
    "consumer.ts",
  ]);

  const [actorReport, consumerReport, contextReport] = report.files;
  assert.ok(actorReport && consumerReport && contextReport);
  assert.equal(actorReport.path, "actor.ts");
  assertContextReaders(contextReport);
  assertPrimitiveAndSizes(actorReport);
  assertRepetition(actorReport, consumerReport);
  assertControlSites(actorReport);

  const reordered = fixtureReport(directory, [
    "consumer.ts",
    "actor.ts",
    "context.ts",
  ]);

  assert.equal(await auditJson(report), await auditJson(reordered));
});

test("checks the committed baseline after live source moves, but rejects a corrupted report", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "directorate-audit-git-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));

  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf-8",
      stdio: "pipe",
    }).trim();

  const pkg = path.join(root, "packages/opencode-directorate");
  const src = path.join(pkg, "src");
  const previous = path.join(src, "original.ts");
  const moved = path.join(src, "moved.ts");
  const artifact = path.join(root, "refactor/audit/mechanical.json");
  mkdirSync(src, { recursive: true });
  mkdirSync(path.dirname(artifact), { recursive: true });
  writeFileSync(path.join(pkg, "tsconfig.json"), '{"include":["src/**/*.ts"]}');
  writeFileSync(previous, "// Original evidence\nexport const original = 1;\n");

  git("init", "--quiet");
  git("add", ".");
  git(
    "-c",
    "user.name=Audit Test",
    "-c",
    "user.email=audit@example.invalid",
    "commit",
    "--quiet",
    "--no-gpg-sign",
    "-m",
    "Baseline"
  );
  git("tag", "--no-sign", "sem-base");

  const baseline = git("rev-parse", "HEAD");
  await runAudit(root, []);

  const original = readFileSync(artifact, "utf-8");
  assert.ok(original.includes(`"baseline": "${baseline}"`));
  assert.match(original, /src\/original\.ts/u);
  assert.match(original, /Original evidence/u);

  renameSync(previous, moved);
  writeFileSync(moved, "// Live evidence\nexport const moved = 2;\n");
  assert.match(await runAudit(root, ["--check"]), /^Checked /u);

  const live = await runAudit(root, ["--live"]);
  assert.match(live, /"baseline": null/u);
  assert.match(live, /src\/moved\.ts/u);
  assert.match(live, /Live evidence/u);
  assert.doesNotMatch(live, /original\.ts|Original evidence/u);
  assert.equal(readFileSync(artifact, "utf-8"), original);

  const corrupt = original.replace("Original evidence", "Corrupted evidence");
  writeFileSync(artifact, corrupt);
  await assert.rejects(
    runAudit(root, ["--check"]),
    /mechanical\.json is out of date/u
  );
  assert.equal(readFileSync(artifact, "utf-8"), corrupt);
});

test("the checked-in report matches a fresh scan of sem-base", async () => {
  const root = path.resolve(import.meta.dirname, "../..");
  assert.match(await runAudit(root, ["--check"]), /^Checked /u);
});
