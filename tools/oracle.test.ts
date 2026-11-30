import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";

import { startBatch } from "./oracle-process.ts";
import { oracleLines, receiveBatch } from "./oracle-protocol.ts";

const hello = '{"op":"hello","pid":42,"version":1}';

const hash = "a".repeat(64);

const result = JSON.stringify({
  op: "result",
  scriptHash: hash,
  seq: 0,
  trace: ["raw"],
});

const done = '{"op":"done","count":1}';

test("requires an exact child handshake, current results in order, and a matching footer", () => {
  const batch = receiveBatch(42, [hash]);

  assert.equal(batch.receive(hello), undefined);
  assert.deepEqual(batch.receive(result)?.trace, ["raw"]);
  assert.equal(batch.receive(done), undefined);
  batch.finish();
  assert.throws(() => batch.receive(done), /footer/u);
});

test("does not accept duplicate, stale, out-of-order, truncated, or diagnostic rows", () => {
  const batch = receiveBatch(42, [hash]);

  assert.throws(() => batch.receive(result), /sequence/u);
  assert.throws(() => batch.receive(hello.replace("42", "41")), /hello/u);
  batch.receive(hello);
  assert.throws(() => batch.receive(hello), /hello/u);
  assert.throws(
    () => batch.receive(result.replace(hash, "b".repeat(64))),
    /sequence/u
  );
  assert.throws(
    () => batch.receive(result.replace('"seq":0', '"seq":1')),
    /sequence/u
  );
  assert.throws(() => batch.receive(done), /footer/u);
  assert.throws(() =>
    batch.receive("Warning: stdout is only for protocol rows")
  );
  batch.receive(result);
  assert.throws(() => batch.receive(result), /sequence/u);
  assert.throws(() => batch.finish(), /did not finish/u);
});

test("consumes split frames but rejects a partial final frame", async () => {
  assert.deepEqual(
    await Array.fromAsync(oracleLines(Readable.from(["a", "\nb\n", "c\n"]))),
    ["a", "b", "c"]
  );
  await assert.rejects(
    Array.fromAsync(oracleLines(Readable.from(["a\nb"]))),
    /Unterminated/u
  );
});

const childBatch = (ending: string, signal = new AbortController().signal) =>
  startBatch({
    args: [
      "--input-type=module",
      "--eval",
      `for await (const _chunk of process.stdin) {}
       console.log(JSON.stringify({op:"hello", pid:process.pid, version:1}));
       console.log(${JSON.stringify(result)});
       console.log(${JSON.stringify(done)});
       ${ending}`,
    ],
    cwd: import.meta.dirname,
    env: { ...process.env, NODE_OPTIONS: undefined },
    hashes: [hash],
    input: ["request\n"],
    signal,
  });

test("a complete trace needs both a clean exit and empty stderr", async () => {
  const rows = await Array.fromAsync(childBatch("").rows);

  assert.equal(rows.length, 1);
  await assert.rejects(
    Array.fromAsync(childBatch("process.exitCode = 2;").rows),
    /exited 2/u
  );
  await assert.rejects(
    Array.fromAsync(childBatch('console.error("driver failed");').rows),
    /driver failed/u
  );
});

test("abort reaps a running child and discards all provisional rows", async () => {
  const controller = new AbortController();

  const child = childBatch("setInterval(() => {}, 1000);", controller.signal);
  const first = await child.rows.next();

  assert.equal(first.done, false);
  controller.abort(new Error("stop batch"));
  await assert.rejects(child.rows.next(), /stop batch/u);
  assert.ok(await child.closed);
});
