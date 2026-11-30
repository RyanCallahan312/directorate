import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { blindSource, examPacket } from "./exam.ts";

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
