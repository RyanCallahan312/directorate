import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { Predicate } from "effect";

import { compareTraces } from "./compare.ts";
import { competingReloadScripts } from "./corpus.ts";
import type { ChildRow } from "./oracle-child.ts";
import type { Script } from "./script.ts";
import { hashScript } from "./script.ts";
import { field } from "./world.ts";

const exec = promisify(execFile);
const pluginEntry = new URL(import.meta.resolve("@rc312/opencode-directorate"));
const childTestOptions = { timeout: 120_000 };

const runBatch = async (
  t: TestContext,
  entry: URL,
  scripts: readonly Script[]
) => {
  const request = scripts.map((script, seq) => ({
    op: "run",
    script,
    scriptHash: hashScript(script),
    seq,
  }));

  const pending = exec(
    process.execPath,
    [fileURLToPath(new URL("oracle-child.ts", import.meta.url)), entry.href],
    { signal: t.signal }
  );

  const { child } = pending;
  const { promise: closed, resolve } = Promise.withResolvers<null>();
  child.once("close", () => resolve(null));

  // Abort can reject execFile before close; an early failure can leave a peer running.
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }

    await closed;
  });

  child.stdin?.end(request.map((row) => `${JSON.stringify(row)}\n`).join(""));

  const { stderr, stdout } = await pending;
  assert.equal(stderr, "");
  assert.ok(stdout.endsWith("\n"));

  const [hello, ...rows] = stdout
    .trimEnd()
    .split("\n")
    .map((line): ChildRow => JSON.parse(line));

  const { pid } = child;
  assert.ok(pid !== undefined);
  assert.deepEqual(hello, { op: "hello", pid, version: 1 });
  assert.deepEqual(rows.pop(), { count: scripts.length, op: "done" });
  assert.equal(rows.length, scripts.length);

  const traces = rows.map((row, seq) => {
    assert.equal(row.op, "result");
    assert.equal(row.seq, seq);
    assert.equal(row.scriptHash, request[seq]?.scriptHash);
    assert.equal(row.trace.deadLetters, 0);

    return row.trace;
  });

  return { pid, traces };
};

const create = (session: string) =>
  ({
    agent: "directorate_liaison",
    notification: "emit",
    op: "sessionCreate",
    session,
  }) as const;

const context = {
  name: "session.context",
  op: "hook",
  payload: { agent: "directorate_liaison", system: [], tools: {} },
  session: "ses_liaison",
} as const;

const activate = { op: "activate" } as const;
const barrier = { op: "barrier" } as const;
const close = { op: "close" } as const;

test(
  "a child keeps one realm through reload, resets it per request, and preserves raw signed zero",
  childTestOptions,
  async (t) => {
    const { traces } = await runBatch(
      t,
      new URL("oracle-world.fixture.ts", import.meta.url),
      [
        {
          steps: [
            activate,
            create(context.session),
            context,
            { op: "reload" },
            context,
            barrier,
            close,
          ],
        },
        { steps: [activate, create(context.session), context, barrier, close] },
      ]
    );

    const observations = traces.map(({ events }) =>
      events.flatMap(({ data, kind, step }) =>
        kind === "reply"
          ? [
              {
                observation: field(field(data, "after"), "oracleFixture"),
                step,
              },
            ]
          : []
      )
    );

    assert.deepEqual(observations, [
      [
        { observation: { generation: 1, zero: -0 }, step: 2 },
        { observation: { generation: 2, zero: -0 }, step: 4 },
      ],
      [{ observation: { generation: 1, zero: -0 }, step: 2 }],
    ]);
    assert.deepEqual(
      traces.map(({ events }) =>
        events.filter(({ kind }) => kind === "barrier").map(({ step }) => step)
      ),
      [[5], [3]]
    );
  }
);

test(
  "a trace is not published if its worker fails on exit",
  childTestOptions,
  async (t) => {
    await assert.rejects(
      runBatch(
        t,
        new URL("oracle-world.fixture.ts?fail-on-exit", import.meta.url),
        [{ steps: [barrier] }]
      ),
      {
        code: 1,
        stderr: /Oracle world exited 17 without a clean trace/u,
        stdout: /^\{"op":"hello","pid":\d+,"version":1\}\n$/u,
      }
    );
  }
);

const initial = [
  "history.read",
  "session.read",
  "session.wait",
  "session.read",
  "history.read",
];

const reloadOrders = [
  ["history.read", "session.read", "permission.assert"],
  ["permission.assert", "history.read", "session.read"],
  ["history.read", "permission.assert", "session.read"],
];

assert.equal(competingReloadScripts.length, reloadOrders.length);

for (const [index, tail] of reloadOrders.entries()) {
  test(
    `reload racing a tool preserves the shared session order: ${tail.join(" → ")}`,
    childTestOptions,
    async (t) => {
      const script = competingReloadScripts[index];
      assert.ok(script);

      const {
        traces: [trace],
      } = await runBatch(t, pluginEntry, [script]);

      assert.ok(trace);
      const reload = script.steps.findIndex(({ op }) => op === "reload");
      assert.notEqual(reload, -1);

      const lane = trace.events.filter(
        ({ kind, step, subject }) =>
          step >= reload &&
          subject === "ses_auditor" &&
          (initial.includes(kind) || kind === "permission.assert")
      );

      assert.deepEqual(
        lane.map(({ kind }) => kind),
        [...initial, ...tail]
      );

      const permission = lane.find(({ kind }) => kind === "permission.assert");

      const reply = trace.events.find(
        ({ data, kind }) =>
          kind === "reply" && field(data, "name") === "directorate_diff"
      );

      assert.ok(permission && reply);
      assert.ok(field(reply.data, "value"));
      assert.deepEqual(permission.data, {
        action: "directorate_diff",
        agent: "directorate_auditor",
        resources: [reply.subject.replace(/^review:/u, "")],
        save: [],
        sessionID: "ses_auditor",
        source: {
          id: `oracle-call-${reply.step}`,
          messageID: `msg_oracle_call_${reply.step}`,
          type: "tool",
        },
      });
    }
  );
}

const seal = (session: string) =>
  ({
    agent: "directorate_liaison",
    input: { mode: "default", target: { kind: "local" } },
    name: "directorate_seal",
    op: "tool",
    session,
  }) as const;

test(
  "an earlier review cannot leak its session binding into an independent review with the same seal ID",
  childTestOptions,
  async (t) => {
    const predecessor: Script = {
      steps: [
        activate,
        create(context.session),
        seal(context.session),
        barrier,
        close,
        barrier,
      ],
    };

    const probe: Script = {
      steps: [
        activate,
        create("ses_other"),
        seal("ses_other"),
        barrier,
        create(context.session),
        context,
        barrier,
        close,
        barrier,
      ],
    };

    const [base, candidate] = await Promise.all([
      runBatch(t, pluginEntry, [probe]),
      runBatch(t, pluginEntry, [predecessor, probe]),
    ]);

    assert.notEqual(base.pid, candidate.pid);

    const [alone] = base.traces;
    const [before, after] = candidate.traces;
    assert.ok(alone && before && after);

    const sealAnswer = ({ events }: typeof alone) => {
      const reply = events.find(
        ({ kind, data }) =>
          kind === "reply" && field(data, "name") === "directorate_seal"
      );

      const content = field(field(reply?.data, "value"), "content");
      assert.ok(Predicate.isString(content));

      return /Containment sealed `(?<id>directorate-\d{14}-[\da-f]{6})`/u.exec(
        content
      )?.groups?.id;
    };

    const id = sealAnswer(before);
    assert.ok(id, "expected a new seal ID in the tool reply");
    assert.equal(sealAnswer(alone), id);
    assert.equal(sealAnswer(after), id);

    // A retained hint from the predecessor makes the hook read the other
    // session's seal.json. Raw host observations expose that read.
    const hookEvents = ({ events }: typeof alone) =>
      events.filter(({ step }) => step === 5);

    assert.ok(hookEvents(alone).some(({ kind }) => kind === "reply"));

    for (const trace of [alone, after]) {
      assert.ok(
        !hookEvents(trace).some(
          ({ data, kind }) =>
            kind === "fs.read" &&
            String(field(data, "file")).endsWith("/seal.json")
        ),
        "the unrelated session must not look up the other review's seal"
      );
    }

    assert.equal(compareTraces(alone, after), undefined);
  }
);
