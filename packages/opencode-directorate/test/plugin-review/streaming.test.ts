import { test } from "bun:test";
// Streaming Compliance in iterate: a broken-today card the risk-budget gate passes reaches Compliance before discovery ends.
import assert from "node:assert/strict";

import { isOutstanding } from "../../src/dispatch/run.ts";
import { runScoped, writeTree } from "../effect-test.ts";
import { harness, present, repo, sealOf, settled } from "../harness.ts";
import { testSignal } from "../logs.ts";
import { add, following, LIAISON, readSealJson } from "../plugin-support.ts";

const brokenToday = {
  blast_radius: "module",
  impact: "broken-today",
  root_cause: "unchecked divisor",
  trigger_realism: "proven-caller",
} as const;

const storedSeal = async (seal: string) => await runScoped(readSealJson(seal));

/** Whether the run launched by `call` is still going (launching or running). */
const stillGoing = async (seal: string, call: string) => {
  const { children } = await storedSeal(seal);

  return isOutstanding(present(children.find((c) => c.call === call)));
};

type Call = Awaited<ReturnType<typeof harness>>["call"];

/** Seals the local changes in `mode` as the Liaison and returns the seal id. */
const sealLocal = async (call: Call, mode: string) => {
  const { content } = await call(
    "directorate_seal",
    { mode, target: { kind: "local" } },
    LIAISON,
    "lead"
  );

  return sealOf(content);
};

test("[case:streaming-compliance] iterate streams a broken-today card to Compliance, which verifies it while both discovery Auditors still run", async () => {
  const { call, launch } = await harness(repo());

  const seal = await sealLocal(call, "iterate");

  await launch(
    "c1",
    "directorate_auditor",
    "lens: correctness\nseal: x\nquestion: q1",
    "a",
    "running"
  );

  await launch(
    "c2",
    "directorate_auditor",
    "lens: performance\nseal: x\nquestion: q2",
    "b",
    "running"
  );

  const follow = following(testSignal());

  let woke: string | undefined;

  const waiting = call(
    "directorate_wait",
    { seal },
    undefined,
    undefined,
    follow.run
  ).then(({ content }) => {
    woke = content;

    return content;
  });

  await Promise.race([follow.started, waiting.then(() => assert.fail(woke))]);

  const receipt = await call(
    "directorate_ledger_add",
    add(seal, brokenToday),
    "directorate_auditor",
    "a"
  );

  await settled(undefined, testSignal());

  assert.match(
    woke ?? "(directorate_wait is still following the review)",
    /Ready for directorate_compliance now \(broken-today leads the risk-budget gate streamed\): F1 "Division by zero" \(important, by directorate_auditor\)\. Dispatch directorate_compliance with entries: \[F1\]/u,
    "[assert:wait-surfaces-streamed-lead] the first qualifying card wakes the Liaison while discovery runs"
  );
  assert.match(
    receipt.content,
    /^Recorded F1 \(open\)\. Streamed to Compliance as a broken-today lead/mu
  );
  assert.match(woke ?? "", /Still running \(2\): directorate_auditor/u);
  assert.ok(await stillGoing(seal, "c1"));
  assert.ok(await stillGoing(seal, "c2"));

  await launch(
    "c3",
    "directorate_compliance",
    "seal: x\nentries: [F1]",
    "v",
    "running"
  );

  await settled();
  await call(
    "directorate_ledger_verdict",
    {
      evidence: ["src/a.ts:2"],
      id: "F1",
      call: "c3",
      rationale: "y=0 reaches the division from the exported caller",
      seal,
      verdict: "confirmed",
    },
    "directorate_compliance",
    "v"
  );

  const verified = await storedSeal(seal);

  assert.deepEqual(verified.leads, ["F1"]);
  assert.deepEqual(
    verified.children.map((c) => [c.agent, isOutstanding(c)]),
    [
      ["directorate_auditor", true],
      ["directorate_auditor", true],
      ["directorate_compliance", true],
    ],
    "[assert:verified-before-discovery-ends] Compliance verified F1 before either discovery Auditor finished"
  );

  const listed = await call(
    "directorate_ledger_list",
    { seal, status: "confirmed" },
    LIAISON
  );

  assert.match(listed.content, /F1/u);
});

test("[case:iterate-snapshot-drift] an edit after an iterate seal is the next delta: the filing proceeds without a drift hold and lists it for a re-check", async () => {
  const dir = repo();
  const { call } = await harness(dir);
  const seal = await sealLocal(call, "iterate");

  await call("directorate_diff", { seal });
  await runScoped(
    writeTree(dir, { "src/a.ts": "export const a = 2\n// edited\n" })
  );

  const content = await call("directorate_report", { seal })
    .then((reply) => reply.content)
    .catch(String);

  assert.match(
    content,
    /Next delta \(edited after this snapshot was sealed; a re-check reads them fresh\): `src\/a\.ts`/u,
    "[assert:snapshot-drift-queues-delta] the moved file is recorded as the next delta"
  );
  assert.doesNotMatch(content, /Protocol hold \(Containment Drift\)/u);

  const filed = await storedSeal(seal);

  assert.deepEqual(filed.staleFiles, ["src/a.ts"]);
});

test("standard discovery wakes the owner before the Auditor exits; completion alone does not settle a batch", async () => {
  const { call, launch } = await harness(repo());
  const seal = await sealLocal(call, "standard");

  const audit = await launch(
    "discovery",
    "directorate_auditor",
    "lens: correctness\nquestion: Who passes zero?",
    "scout",
    "completed"
  );

  await settled();
  const follow = following(testSignal());

  const waiting = call(
    "directorate_wait",
    { seal },
    undefined,
    undefined,
    follow.run
  );

  await Promise.race([
    follow.started,
    waiting.then(({ content }) => assert.fail(content)),
  ]);

  await call(
    "directorate_ledger_add",
    add(seal),
    "directorate_auditor",
    "scout"
  );
  const prompted = await waiting;

  assert.match(prompted.content, /Ready for directorate_compliance now .*F1/u);
  assert.ok(await stillGoing(seal, "discovery"));

  const done = await launch(
    "batch",
    "directorate_compliance",
    "entries: [F1]",
    "challenger",
    "completed"
  );

  await done();
  await audit();
  await settled();
  const review = await call("directorate_wait", { seal });
  assert.match(
    review.content,
    /F1 .*unaccounted for \(completed without a decision or return\)/u
  );
});
