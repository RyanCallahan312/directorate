import assert from "node:assert/strict";
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { repo as harnessRepo } from "../harness.ts";
import { g, repo as reviewRepo } from "../review-support.ts";

const config = (dir: string) => path.join(dir, ".git", "config");

for (const [name, repo, file, status] of [
  ["harness", harnessRepo, "src/a.ts", " M src/a.ts\n M src/b.ts\n"],
  ["review", reviewRepo, "src/math.ts", ""],
] as const) {
  test(`${name} fixture copies keep their own working tree, Git index, and refs`, () => {
    const first = repo();
    const second = repo();
    const original = readFileSync(path.join(second, file), "utf-8");
    const head = g(second, "rev-parse", "HEAD");
    const originalConfig = readFileSync(config(second), "utf-8");

    assert.notEqual(first, second);
    assert.notEqual(
      statSync(path.join(first, ".git", "index")).ino,
      statSync(path.join(second, ".git", "index")).ino
    );
    assert.equal(g(first, "rev-parse", "HEAD"), head);
    assert.equal(g(first, "status", "--porcelain"), status);
    assert.equal(g(second, "status", "--porcelain"), status);
    assert.deepEqual(
      g(
        first,
        "config",
        "--local",
        "--show-origin",
        "--get-regexp",
        "^(core\\.autocrlf|user\\.(email|name))$"
      )
        .trim()
        .split("\n")
        .toSorted(),
      [
        "file:.git/config\tcore.autocrlf false",
        "file:.git/config\tuser.email t@e.com",
        "file:.git/config\tuser.name t",
      ]
    );
    appendFileSync(config(first), "\n[fixture]\n\tcopy = first\n");
    assert.equal(readFileSync(config(second), "utf-8"), originalConfig);

    writeFileSync(path.join(first, file), "fixture isolation\n");
    g(first, "add", "--", file);
    assert.match(g(first, "diff", "--cached"), /\+fixture isolation/u);
    assert.equal(g(second, "diff", "--cached"), "");
    assert.equal(readFileSync(path.join(second, file), "utf-8"), original);

    g(first, "commit", "-qm", "fixture isolation");
    assert.notEqual(g(first, "rev-parse", "HEAD"), head);
    assert.equal(g(second, "rev-parse", "HEAD"), head);

    const third = repo();
    assert.equal(g(third, "rev-parse", "HEAD"), head);
    assert.equal(g(third, "status", "--porcelain"), status);
    assert.equal(readFileSync(path.join(third, file), "utf-8"), original);
    assert.equal(readFileSync(config(third), "utf-8"), originalConfig);
  });
}
