import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { blindSource, examPacket } from "./exam.ts";
import { sourceRoot } from "./ledger-check.ts";

const remove = (directory: string) =>
  rmSync(directory, { force: true, recursive: true });

const readView = (directory: string) =>
  readFileSync(path.join(directory, "platform/view.tsx"), "utf-8");

test("blind source hides comments without changing types, literals, token separation, or locations", () => {
  const input = [
    'const url: string = "https://example.org/*secret*/";',
    `const sample = \`// \${1 /* answer */ + 2}\`;`,
    "const slashes = /\\/\\//; // rubric",
    "const shown = (a: number) => a/** reason 😃 */in { 1: true };",
    "/* answer key",
    "hidden here */",
  ].join("\r\n");

  const actual = blindSource("sample.ts", input);

  assert.equal(actual.length, input.length);
  assert.equal(actual.indexOf("in { 1"), input.indexOf("in { 1"));
  assert.deepEqual(
    actual.split("\r\n").map((line) => line.length),
    input.split("\r\n").map((line) => line.length)
  );
  assert.match(
    actual,
    /const url: string = "https:\/\/example\.org\/\*secret\*\/";/u
  );
  assert.match(actual, /`\/\/ \$\{1 +\+ 2\}`/u);
  assert.ok(actual.includes(String.raw`/\/\//;`));
  assert.doesNotMatch(actual, /answer|rubric|reason|hidden/u);
});

test("root modules accompany exactly the slice whose exam covers them", (t) => {
  for (const [slice, expected] of Object.entries({
    "feature/settings": ["gui.ts", "rpc.ts", "tui.ts"],
    package: ["index.ts"],
    seal: ["exclusions.ts"],
  })) {
    const { directory } = examPacket("sem-base", slice);
    t.after(() => rmSync(directory, { force: true, recursive: true }));

    const names = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .toSorted();

    assert.deepEqual(names, expected);
  }
});

test("the reader receives only the selected slice at the pinned commit", (t) => {
  const { directory, modules } = examPacket("sem-base", "feature/agents");
  t.after(() => rmSync(directory, { force: true, recursive: true }));

  const files = readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  });

  assert.deepEqual(
    files
      .flatMap((f) =>
        f.isFile()
          ? [path.relative(directory, path.join(f.parentPath, f.name))]
          : []
      )
      .toSorted(),
    ["agent.ts", "agents.ts", "access.ts", "registration.ts"]
      .map((name) => `feature/agents/${name}`)
      .toSorted()
  );
  assert.equal(modules, 4);

  const reader = readFileSync(
    path.join(directory, "feature/agents/agent.ts"),
    "utf-8"
  );

  assert.ok(reader.includes("export class Agent "));
  assert.throws(
    () => examPacket("sem-base", "../../test"),
    /Not a Directorate slice/u
  );
});

test("packets include all TypeScript source extensions, but only sem-base is stripped", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "directorate-exam-repo-"));

  t.after(() => remove(cwd));

  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();

  const write = (file: string, source: string) => {
    const target = path.join(cwd, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, source);
  };

  const commit = (message: string) => {
    git("add", ".");
    git(
      "-c",
      "user.name=Exam Fixture",
      "-c",
      "user.email=fixture@example.com",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-qm",
      message
    );
  };

  git("init", "--quiet", "--template=");
  git("config", "core.autocrlf", "false");

  const root = `${sourceRoot}/platform`;
  const comment = "/* hidden 😃\u2028answer */";
  const jsx = 'export const view = <p title="/*literal*/">// text{1}</p>;\r\n';
  const withComment = jsx.replace("{1}", `{${comment}1}`);
  write(`${root}/view.tsx`, withComment);
  write(`${root}/client.mts`, 'export const value = "// string";\r\n');
  write(`${root}/runtime.cts`, "export = { answer: 1 };\n");
  write(`${root}/host.d.ts`, "export declare const Host: unique symbol;\n");
  write(`${root}/README.md`, "# Excluded slice documentation\n");
  write(
    `${sourceRoot}/seal/record.ts`,
    "// Other slice\nexport const id = 1;\n"
  );
  write("refactor/exam/platform/key.md", "# Excluded answer key\n");
  write(
    "packages/opencode-directorate/test/platform.test.ts",
    "// Excluded test\n"
  );
  symlinkSync("README.md", path.join(cwd, `${root}/doc.ts`));
  commit("Baseline");
  git("tag", "sem-base");

  const base = examPacket(git("rev-parse", "HEAD"), "platform", cwd);
  t.after(() => remove(base.directory));
  const files = ["client.mts", "host.d.ts", "runtime.cts", "view.tsx"];
  assert.deepEqual(readdirSync(base.directory), ["platform"]);
  assert.deepEqual(
    readdirSync(path.join(base.directory, "platform")).toSorted(),
    files
  );
  assert.equal(base.modules, files.length);

  const blank = comment.replaceAll(/[^\u2028]/gu, (character) =>
    " ".repeat(character.length)
  );

  assert.equal(readView(base.directory), withComment.replace(comment, blank));

  write(`${root}/view.tsx`, jsx);
  commit("Clean candidate");
  const candidate = examPacket("HEAD", "platform", cwd);
  t.after(() => remove(candidate.directory));
  assert.equal(candidate.modules, files.length);
  assert.deepEqual(readdirSync(candidate.directory), ["platform"]);
  assert.deepEqual(
    readdirSync(path.join(candidate.directory, "platform")).toSorted(),
    files
  );
  assert.equal(readView(candidate.directory), jsx);

  write(`${root}/view.tsx`, withComment);
  commit("Commented candidate");
  assert.throws(() => examPacket("HEAD", "platform", cwd), {
    message: `Candidate exam source contains comments: ${root}/view.tsx`,
  });
});
