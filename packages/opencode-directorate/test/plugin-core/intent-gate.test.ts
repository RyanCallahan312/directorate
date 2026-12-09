import { test } from "bun:test";
// Stage 0 through the plugin: the Adaptive Confidence Gate pauses dispatch on a concrete conflict and lets a clear request proceed.
import assert from "node:assert/strict";

import { runScoped } from "../effect-test.ts";
import { harness, present, repo, sealOf } from "../harness.ts";
import type { PermissionHookEvent } from "../harness.ts";
import { readSealJson } from "../plugin-support.ts";

const CHILDREN = [
  "directorate_auditor",
  "directorate_seat",
  "directorate_compliance",
] as const;

const dispatches = async (
  h: Awaited<ReturnType<typeof harness>>,
  child: string
) => {
  const event: PermissionHookEvent = {
    action: "subagent",
    agent: "directorate_liaison",
    effect: "allow",
    resources: [child],
    sessionID: h.S("lead"),
  };

  await present(h.hooks["permission.evaluate"])(event);

  return event;
};

/** The permission decision for each Directorate child the Liaison may dispatch. */
const decisions = (h: Awaited<ReturnType<typeof harness>>) =>
  Promise.all(CHILDREN.map((child) => dispatches(h, child)));

const headOf = (dir: string) =>
  new TextDecoder()
    .decode(Bun.spawnSync(["git", "-C", dir, "rev-parse", "HEAD"]).stdout)
    .trim();

test("[case:intent-stage-sha-pause] a request to re-check a commit outside the sealed range pauses every dispatch until the requester confirms", async () => {
  const h = await harness(repo());

  const sealed = await h.call("directorate_seal", {
    intent: { request: "Re-check fix SHA 38f6517 for the division bug." },
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);
  assert.match(
    sealed.content,
    /Intent check \(Stage 0\) paused this review/u,
    "[assert:pause-before-dispatch] the seal result reports the pause"
  );
  assert.match(
    sealed.content,
    /sha-mismatch: The request names commit 38f6517/u
  );

  const paused = await runScoped(readSealJson(seal));
  assert.deepEqual(
    present(paused.intentGate).conflicts.map((c) => c.kind),
    ["sha-mismatch"]
  );
  assert.ok(paused.awaitsIntent);
  assert.deepEqual(paused.children, [], "nothing was dispatched");

  const refused = await decisions(h);
  assert.deepEqual(
    refused.map((e) => e.effect),
    ["deny", "deny", "deny"],
    "[assert:dispatch-waits] every Directorate dispatch waits for the requester"
  );

  for (const event of refused) {
    assert.match(present(event.message), /intent check/u);
  }

  await assert.rejects(
    h.call("directorate_intent", { seal }, "directorate_auditor", "scout"),
    /Only the session that sealed .* may call directorate_intent/u
  );

  const confirmed = await h.call("directorate_intent", {
    answer: { goal: "Did the division fix land?" },
    seal,
  });

  assert.match(confirmed.content, /Intent confirmed; dispatches are open/u);
  assert.match(confirmed.content, /goal: Did the division fix land\?/u);

  const stored = await runScoped(readSealJson(seal));
  assert.equal(stored.awaitsIntent, false);
  assert.ok(present(stored.intentGate).confirmedAt);
  assert.equal(present(stored.brief).goal.text, "Did the division fix land?");

  const opened = await decisions(h);
  assert.deepEqual(
    opened.map((e) => e.effect),
    ["allow", "allow", "allow"]
  );

  await assert.rejects(
    h.call("directorate_intent", { seal }),
    /frozen: the intent check is not waiting/u
  );

  await assert.rejects(
    h.call("directorate_report", { seal }),
    /Protocol hold \(Coverage\)/u
  );

  const directive = await h.call("directorate_report", {
    approach: "ok",
    seal,
  });

  assert.match(
    directive.content,
    /^Intent check: paused on sha-mismatch · confirmed by the requester$/mu
  );
});

test("[case:intent-stage-scope-pause] widening the scope into a subsystem the change never touches pauses before any dispatch", async () => {
  const h = await harness(repo());

  const sealed = await h.call("directorate_seal", {
    intent: { in_scope: ["services/billing"] },
    target: { kind: "local" },
  });

  assert.match(
    sealed.content,
    /untouched-scope: The requested scope names services\/billing/u
  );
  const refused = await dispatches(h, "directorate_auditor");
  assert.equal(refused.effect, "deny");
});

test("[case:intent-stage-clean] a clear request matching the change proceeds with no confirmation turn", async () => {
  const dir = repo();
  const h = await harness(dir);
  const head = headOf(dir);

  const sealed = await h.call("directorate_seal", {
    intent: {
      goal: "Is the new division safe?",
      in_scope: ["src/a.ts"],
      request: `Review the division change on top of ${head.slice(0, 7)}, only src/a.ts.`,
    },
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);
  assert.doesNotMatch(
    sealed.content,
    /Intent check/u,
    "[assert:clean-proceeds] a clear request is not paused"
  );

  const stored = await runScoped(readSealJson(seal));
  assert.equal(stored.intentGate, undefined);
  assert.equal(present(stored.brief).goal.text, "Is the new division safe?");

  const opened = await decisions(h);
  assert.deepEqual(
    opened.map((e) => e.effect),
    ["allow", "allow", "allow"]
  );

  await assert.rejects(
    h.call("directorate_intent", { seal }),
    /frozen/u,
    "there is nothing to confirm"
  );
});

test("a re-check whose request names a commit outside the new seal pauses before any dispatch", async () => {
  const h = await harness(repo());

  const first = await h.call("directorate_seal", {
    intent: { goal: "Is the division safe?" },
    target: { kind: "local" },
  });

  const earlier = sealOf(first.content);

  await assert.rejects(
    h.call("directorate_report", { seal: earlier }),
    /Protocol hold \(Coverage\)/u
  );

  await h.call("directorate_report", { approach: "ok", seal: earlier });

  const recheck = await h.call("directorate_seal", {
    intent: { request: "Recheck the fix in 38f6517." },
    question: "the retry path",
    recheck: earlier,
  });

  assert.match(
    recheck.content,
    /sha-mismatch: The request names commit 38f6517/u
  );
  assert.match(
    recheck.content,
    /goal: Is the division safe\?/u,
    "the brief carries over"
  );

  const stored = await runScoped(readSealJson(sealOf(recheck.content)));
  assert.deepEqual(
    present(stored.brief)
      .inScope.filter((c) => c.userStated)
      .map((c) => c.text),
    ["the retry path"],
    "the re-check's new focus reaches the carried brief"
  );

  const refused = await decisions(h);
  assert.deepEqual(
    refused.map((e) => e.effect),
    ["deny", "deny", "deny"]
  );
});
