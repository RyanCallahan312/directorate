import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(
  new URL("compiler-lifecycle-fixtures/close.mjs", import.meta.url)
);

const closeInCli = (mode: "fd-error" | "stuck") =>
  spawnSync(process.execPath, [fixture, mode], {
    encoding: "utf-8",
    env: {
      ...process.env,
      NODE_OPTIONS: undefined,
      NODE_TEST_CONTEXT: undefined,
    },
    timeout: 15_000,
  });

test("a native compiler pipe-close error propagates and both sessions reap", () => {
  const { error, status, signal, stdout, stderr } = closeInCli("fd-error");

  assert.ifError(error);
  assert.equal(signal, null);
  assert.equal(status, 0, stderr);
  assert.equal(stderr, "");
  assert.equal(stdout, "original EBADF propagated; both children reaped\n");
});

test("delayed healthy shutdowns drain; only the child ignoring EOF fails the CLI", () => {
  const { error, status, signal, stdout, stderr } = closeInCli("stuck");

  assert.ifError(error);
  assert.equal(signal, null);
  assert.equal(status, 1, stderr);
  assert.equal(
    stdout,
    "healthy children drained; stuck child reaped\n",
    stderr
  );
  assert.match(
    stderr,
    /^fixture received EOF\nSyncRpcChannel: native TypeScript process \d+ did not exit within \d+ ms after EOF; forcing shutdown\n$/u
  );
});
