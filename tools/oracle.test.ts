import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import type { Script } from "../packages/opencode-directorate/test/blackbox/script.ts";
import type { RawEvent } from "../packages/opencode-directorate/test/blackbox/trace.ts";
import { withMutation } from "./oracle-admission.ts";
import { startBatch } from "./oracle-process.ts";
import { oracleLines, receiveBatch } from "./oracle-protocol.ts";
import { runPair } from "./oracle-run.ts";
import { validateCompletion } from "./oracle-trace.ts";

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

test("the protocol preserves signed zero in an observation", () => {
  const batch = receiveBatch(42, [hash]);

  batch.receive(hello);
  assert.ok(
    Object.is(batch.receive(result.replace('["raw"]', "-0"))?.trace, -0)
  );
  batch.receive(done);
  batch.finish();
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

test(
  "an exited left child keeps its exact rows while the right predecessor waits",
  { timeout: 5000 },
  async () => {
    const controller = new AbortController();

    const left = childBatch("", controller.signal);

    const right = startBatch({
      args: [
        "--input-type=module",
        "--eval",
        `import { once } from "node:events";
       for await (const _chunk of process.stdin) {}
       const keepAlive = setInterval(() => {}, 1000);
       const release = once(process, "SIGUSR2");
       const emit = (row) => console.log(JSON.stringify(row));
       emit({op:"hello",pid:process.pid,version:1});
       emit({op:"result",seq:0,scriptHash:${JSON.stringify(hash)},trace:"ready"});
       await release;
       clearInterval(keepAlive);
       emit({op:"result",seq:1,scriptHash:${JSON.stringify(hash)},trace:"predecessor"});
       emit({op:"done",count:2});`,
      ],
      cwd: import.meta.dirname,
      env: { ...process.env, NODE_OPTIONS: undefined },
      hashes: [hash, hash],
      input: ["request\n"],
      signal: controller.signal,
    });

    try {
      const ready = await right.rows.next();

      assert.equal(ready.value?.trace, "ready");
      const predecessor = right.rows.next();

      assert.equal(await left.closed, undefined);
      assert.ok(right.pid);
      process.kill(right.pid, "SIGUSR2");
      const completed = await predecessor;

      assert.equal(completed.value?.trace, "predecessor");
      const footer = await right.rows.next();

      assert.equal(footer.done, true);
      const rows = await Array.fromAsync(left.rows);

      assert.deepEqual(
        rows.map(({ raw }) => raw),
        [result]
      );
    } finally {
      controller.abort();
      await Promise.all([left.closed, right.closed]);
    }
  }
);

test("abort reaps a running child and discards all provisional rows", async () => {
  const controller = new AbortController();

  const child = childBatch("setInterval(() => {}, 1000);", controller.signal);
  const first = await child.rows.next();

  assert.equal(first.done, false);
  controller.abort(new Error("stop batch"));
  await assert.rejects(child.rows.next(), /stop batch/u);
  assert.ok(await child.closed);
});

test(
  "abandonment reaps a child even when its reader stops mid-batch",
  { timeout: 5000 },
  async () => {
    const controller = new AbortController();

    const child = childBatch(
      'process.stdout.write("x".repeat(2 ** 20)); setInterval(() => {}, 1000);',
      controller.signal
    );

    const first = await child.rows.next();

    assert.equal(first.done, false);
    controller.abort();
    assert.ok(await child.closed);
  }
);

const taskScript: Script = {
  steps: [
    {
      delivery: "queue",
      name: "directorate-ship",
      op: "command",
      session: "ses_lead",
      task: "open",
      text: "--scope local",
    },
    { op: "join", task: "open" },
    {
      action: "cancel",
      message: "one",
      notification: "emit",
      op: "inboxSettle",
      session: "ses_lead",
    },
    { op: "barrier" },
  ],
};

const validate = (sample: readonly RawEvent[]) =>
  validateCompletion(taskScript, {
    deadLetters: 0,
    events: sample,
    freshIds: [],
    roots: {},
  });

test("complete outcomes and join/cancel receipts must match the actual script", () => {
  const events: readonly RawEvent[] = [
    {
      data: { op: "command", task: "open" },
      kind: "step",
      order: 0,
      step: 0,
      subject: "script",
    },
    {
      data: { error: "ShipCommandRefused" },
      kind: "reply",
      order: 1,
      step: 0,
      subject: "ship:ses_lead",
    },
    {
      data: { op: "join", task: "open" },
      kind: "step",
      order: 2,
      step: 1,
      subject: "script",
    },
    {
      data: { action: "cancel", op: "inboxSettle" },
      kind: "step",
      order: 3,
      step: 2,
      subject: "script",
    },
    { data: null, kind: "barrier", order: 4, step: 3, subject: "script" },
    {
      data: { op: "barrier" },
      kind: "step",
      order: 5,
      step: 3,
      subject: "script",
    },
  ];

  validate(events);
  assert.throws(
    () => validate(events.filter(({ kind }) => kind !== "reply")),
    /completed command outcome/u
  );
  assert.throws(
    () => validate(events.filter(({ kind }) => kind !== "barrier")),
    /script barriers/u
  );
  assert.throws(
    () => validate(events.filter(({ step }) => step !== 2)),
    /step receipts/u
  );
  assert.throws(
    () =>
      validate(
        events.map((event) =>
          event.step === 2
            ? { ...event, data: { action: "deliver", op: "inboxSettle" } }
            : event
        )
      ),
    /Receipt does not match inboxSettle/u
  );
  assert.throws(
    () =>
      validate(
        events
          .map((event) => ({
            ...event,
            order:
              event.order === 1 || event.order === 2
                ? 3 - event.order
                : event.order,
          }))
          .toSorted((a, b) => a.order - b.order)
      ),
    /Join open did not observe a completed outcome/u
  );
});

test("mutation matches exactly once, runs with replacement bytes, and restores on throw", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "directorate-oracle-test-"));

  t.after(() => rm(root, { force: true, recursive: true }));

  const file = "src/edit.ts";
  const absolute = path.join(root, file);

  await mkdir(path.dirname(absolute));
  await writeFile(absolute, "const a = 0; // repeat repeat\n");

  const control = {
    edits: [{ file, find: "repeat", replace: "bad" }],
    guards: [],
    id: "probe",
  };

  await assert.rejects(
    withMutation(root, control, () => {
      throw new Error("ran after mismatched edit");
    }),
    /matched 2 times/u
  );
  await assert.rejects(
    withMutation(
      root,
      { ...control, edits: [{ file, find: /0/u, replace: "1" }] },
      async () => {
        assert.match(await readFile(absolute, "utf-8"), /a = 1;/u);

        throw new Error("child failed");
      }
    ),
    /child failed/u
  );
  assert.equal(
    await readFile(absolute, "utf-8"),
    "const a = 0; // repeat repeat\n"
  );
});

const fixtureSide = async (
  root: string,
  name: string,
  boundary: number,
  exitCode = 0,
  reuseRoot = false
) => {
  const packageRoot = path.join(root, name);

  const driver = path.join(packageRoot, "test/blackbox");

  await mkdir(driver, { recursive: true });
  await writeFile(
    path.join(packageRoot, "package.json"),
    '{"type":"module"}\n'
  );
  await writeFile(
    path.join(driver, "oracle-child.ts"),
    `
    import { createInterface } from "node:readline";
    const out = (row) => console.log(JSON.stringify(row));
    out({op:"hello",version:1,pid:process.pid});
    let count = 0;
    for await (const line of createInterface({input:process.stdin})) {
      const {seq,scriptHash,script} = JSON.parse(line);
      const events = script.steps.flatMap((_, step) => [
        {data:${boundary},kind:"barrier",order:step * 2,step,subject:"script"},
        {data:{op:"barrier"},kind:"step",order:step * 2 + 1,step,subject:"script"},
      ]);
      const root = process.env.HOME + "/" + (${reuseRoot} ? "same" : seq);
      const roots = {HOME:root + "/home",REPO:root + "/repo",STATE:root + "/state"};
      out({op:"result",seq,scriptHash,trace:{deadLetters:0,events,freshIds:[],roots}});
      count++;
    }
    out({op:"done",count});
    process.exitCode = ${exitCode};
  `
  );

  return {
    commit: name,
    entry: pathToFileURL(path.join(packageRoot, "src/index.ts")),
    packageRoot,
  };
};

test("only a fully completed comparison can return a replayable difference", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "directorate-oracle-pair-"));

  t.after(() => rm(root, { force: true, recursive: true }));

  const [base, different, broken, stateful] = await Promise.all([
    fixtureSide(root, "base", 0),
    fixtureSide(root, "different", 1),
    fixtureSide(root, "broken", 1, 2),
    fixtureSide(root, "stateful", 0, 0, true),
  ]);

  const script = { steps: [{ op: "barrier" }] } as const satisfies Script;
  const signal = AbortSignal.timeout(5000);

  const compared = await runPair(base, different, [script], signal);

  assert.equal(compared.count, 1);
  assert.notEqual(...compared.pids);
  assert.deepEqual(compared.difference?.request.script, script);
  assert.equal(compared.difference?.difference.candidate?.data, 1);
  let diagnosed = false;

  await assert.rejects(
    runPair(base, different, [script], signal, {
      diagnose: ({ error, lastBaseRow, lastCandidateRow, request }) => {
        diagnosed = true;
        assert.deepEqual(request?.script, script);
        assert.match(lastBaseRow ?? "", /"trace"/u);
        assert.match(lastCandidateRow ?? "", /"trace"/u);
        assert.match(error, /unfinished batch is not admission evidence/u);
      },
      stopOnDifference: true,
    }),
    /unfinished batch is not admission evidence/u
  );
  assert.equal(diagnosed, true);
  await assert.rejects(runPair(base, broken, [script], signal), /exited 2/u);
  await assert.rejects(
    runPair(base, different, [script, script], signal),
    /Duplicate executable/u
  );

  const second = {
    steps: [{ op: "barrier" }, { op: "barrier" }],
  } as const satisfies Script;

  await assert.rejects(
    runPair(base, stateful, [script, second], signal),
    /reused or escaped/u
  );
});
