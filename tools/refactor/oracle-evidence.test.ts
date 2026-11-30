import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { filingReplayScript } from "../../packages/opencode-directorate/test/blackbox/corpus.ts";
import {
  decodeRunRequest,
  hashScript,
} from "../../packages/opencode-directorate/test/blackbox/script.ts";
import { recordShipIssues } from "../../packages/opencode-directorate/test/blackbox/ship-issuance.fixture.ts";
import type { RawTrace } from "../../packages/opencode-directorate/test/blackbox/trace.ts";
import {
  assertFreshReplayKilled,
  RestorationError,
  withMutation,
} from "../oracle-admission.ts";
import { runPair } from "../oracle-run.ts";
import { validateCompletion } from "../oracle-trace.ts";

test("restoration checks original bytes even on child failure, and waits for other files after a failed write", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "directorate-restore-"));

  t.after(() => rm(root, { force: true, recursive: true }));

  const first = path.join(root, "a.ts");
  const second = path.join(root, "b.ts");
  const original = Buffer.from([0xff, 0x61]);

  const control = {
    edits: ["a.ts", "b.ts"].map((file) => ({ file, find: "a", replace: "b" })),
    guards: [],
    id: "restore",
  };

  await Promise.all([writeFile(first, original), writeFile(second, original)]);

  let checked = false;

  await assert.rejects(
    withMutation(
      root,
      control,
      async () => {
        assert.match(await readFile(second, "utf-8"), /b$/u);
        throw new Error("child failed");
      },
      () => {
        checked = true;
      }
    ),
    /child failed/u
  );
  assert.ok(checked);
  assert.deepEqual(await readFile(first), original);
  assert.deepEqual(await readFile(second), original);

  await assert.rejects(
    withMutation(
      root,
      control,
      async () => {
        await rm(first);
        await mkdir(first);
      },
      () => assert.fail("a failed restore cannot be marked checked")
    ),
    RestorationError
  );
  assert.deepEqual(await readFile(second), original);
});

const lateReply = (task?: string): RawTrace => ({
  deadLetters: 0,
  events: [
    {
      data: task === undefined ? { op: "command" } : { op: "command", task },
      kind: "step",
      order: 0,
      step: 0,
      subject: "script",
    },
    { data: null, kind: "reply", order: 1, step: 0, subject: "script" },
  ],
  freshIds: [],
  roots: {},
});

test("completion rejects an awaited late reply and an unjoined task with a reply", () => {
  const step = {
    delivery: "queue",
    name: "directorate-ship",
    op: "command",
    session: "ses_lead",
    text: "--scope local",
  } as const;

  assert.throws(
    () => validateCompletion({ steps: [step] }, lateReply()),
    /replied after its completion receipt/u
  );
  assert.throws(
    () =>
      validateCompletion(
        { steps: [{ ...step, task: "open" }] },
        lateReply("open")
      ),
    /unjoined tasks: open/u
  );
});

const notice = (phase: "attempt" | "admitted", id: string) => ({
  at: "2026-01-01T00:00:00.000Z",
  id,
  phase,
  seal: "directorate-20260101000000-c0c0c0",
});

test("a fresh-on-replay kill needs the raw ordered witness from both sides", () => {
  const literal = "msg_b76daa800001pbHBJnQZD8kspC";

  const reason =
    "candidate: filing replay requires two raw attempts with the same ID and one admission";

  const base = [
    notice("attempt", literal),
    notice("admitted", literal),
    notice("attempt", literal),
  ];

  const candidate = [
    notice("attempt", "msg_first"),
    notice("admitted", "msg_first"),
    notice("attempt", "msg_second"),
    notice("admitted", "msg_second"),
  ];

  const witness = {
    difference: { reason },
    filing: { base, candidate },
    request: decodeRunRequest({
      op: "run",
      script: filingReplayScript,
      scriptHash: hashScript(filingReplayScript),
      seq: 0,
    }),
  };

  assertFreshReplayKilled(witness);

  for (const filing of [
    { base: base.map((event) => ({ ...event, id: "wrong" })), candidate },
    { base, candidate: candidate.slice(0, -1) },
    { base, candidate: candidate.toReversed() },
    { base, candidate: candidate.map((event) => ({ ...event, at: "wrong" })) },
  ]) {
    assert.throws(
      () => assertFreshReplayKilled({ ...witness, filing }),
      /raw filing witness/u
    );
  }

  assert.throws(
    () =>
      assertFreshReplayKilled({
        ...witness,
        difference: { reason: reason.replace("candidate:", "base:") },
      }),
    /raw filing witness/u
  );
});

test("completed Ship ID reuse requires raw issuance proof; dirty baselines stay invalid", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "directorate-provenance-"));

  t.after(() => rm(root, { force: true, recursive: true }));

  const side = async (
    name: string,
    deadLetters: number,
    events: RawTrace["events"],
    freshIds: RawTrace["freshIds"]
  ) => {
    const packageRoot = path.join(root, name);
    const driver = path.join(packageRoot, "test/blackbox");

    await mkdir(driver, { recursive: true });
    await writeFile(
      path.join(driver, "oracle-child.ts"),
      `
      const out = (row) => process.stdout.write(JSON.stringify(row) + "\\n");
      out({op:"hello",version:1,pid:process.pid});
      const {seq,scriptHash} = JSON.parse(await Array.fromAsync(process.stdin).then(chunks => Buffer.concat(chunks).toString()));
      const events = ${JSON.stringify(events)};
      events.push({data:{op:"activate"},kind:"step",order:events.length,step:0,subject:"script"});
      const home = process.env.HOME;
      const roots = {HOME:home + "/home",REPO:home + "/repo",STATE:home + "/state"};
      out({op:"result",seq,scriptHash,trace:{deadLetters:${deadLetters},events,freshIds:${JSON.stringify(freshIds)},roots}});
      out({op:"done",count:1});
      `
    );

    return {
      commit: name,
      entry: pathToFileURL(path.join(packageRoot, "unused.ts")),
      packageRoot,
    };
  };

  const first = "msg_000000000001OracleInput001";
  const second = "msg_000000000002OracleInput002";

  const [cleanTrace, reusedTrace, renamedTrace] = await Promise.all([
    recordShipIssues([first, second]),
    recordShipIssues([first, first]),
    recordShipIssues([second, first]),
  ]);

  assert.deepEqual(reusedTrace.freshIds, [
    { kind: "ship-message", origin: "prompt:ses_one:0", value: first },
    { kind: "ship-message", origin: "prompt:ses_two:0", value: first },
  ]);

  const [base, dirty, reused, forged, contradictory, renamed] =
    await Promise.all([
      side("base", 0, cleanTrace.events, cleanTrace.freshIds),
      side("dirty", 1, cleanTrace.events, cleanTrace.freshIds),
      side("reused", 0, reusedTrace.events, reusedTrace.freshIds),
      side("forged", 0, cleanTrace.events, reusedTrace.freshIds),
      side(
        "contradictory",
        0,
        reusedTrace.events,
        reusedTrace.freshIds.map((id) => ({
          ...id,
          origin: "prompt:ses_one:0",
        }))
      ),
      side("renamed", 0, renamedTrace.events, renamedTrace.freshIds),
    ]);

  const scripts = [{ steps: [{ op: "activate" }] }] as const;
  const signal = AbortSignal.timeout(5000);

  const deadLetterDifference = await runPair(base, dirty, scripts, signal);
  assert.equal(
    deadLetterDifference.difference?.difference.reason,
    "dead letters differ: 0 vs 1"
  );
  await assert.rejects(
    runPair(dirty, dirty, scripts, signal),
    /Invalid baseline.*dead letters/u
  );

  const reuseDifference = await runPair(base, reused, scripts, signal);

  assert.match(
    reuseDifference.difference?.difference.reason ?? "",
    /^candidate: reused a raw Ship message ID at prompt:ses_one:0 and prompt:ses_two:0$/u
  );
  assert.deepEqual(
    reuseDifference.difference?.difference.base,
    cleanTrace.events.at(-1)
  );
  assert.deepEqual(
    reuseDifference.difference?.difference.candidate,
    reusedTrace.events.at(-1)
  );

  const equal = await runPair(base, renamed, scripts, signal);

  assert.equal(equal.difference, undefined);

  await assert.rejects(
    runPair(base, forged, scripts, signal),
    /Invalid candidate identity evidence/u
  );
  await assert.rejects(
    runPair(base, contradictory, scripts, signal),
    /Invalid candidate identity evidence/u
  );
  await assert.rejects(
    runPair(reused, reused, scripts, signal),
    /Invalid baseline/u
  );
});
