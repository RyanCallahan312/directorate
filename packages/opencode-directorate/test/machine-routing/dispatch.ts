import assert from "node:assert/strict";
import { test } from "node:test";

import { DateTime, Schema } from "effect";

import { Dispatch, launchTitle } from "../../src/feature/dispatch/lifecycle.ts";
import {
  claimed,
  finished,
  launched,
  resumed,
  returned,
} from "../../src/feature/dispatch/settlement.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { Seal } from "../../src/seal/record.ts";
import { bareSeal } from "../fixtures.ts";

test("routing: pure Dispatch settlement correlates title, return and execution evidence", () => {
  const startedAt = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
  const endedAt = DateTime.add(startedAt, { seconds: 1 });
  const call = CallIdSchema.make("routing-call");
  const session = SessionIdSchema.make("ses_routing_child");

  const run = Dispatch.make({
    agent: "directorate_auditor",
    call,
    description: "Audit",
    prompt: "Audit this region.",
    startedAt,
    status: "launching",
  });

  const pending = launched(bareSeal({}), run);

  assert.ok(pending);
  assert.equal(
    claimed(pending, session, run.agent, "another title"),
    undefined,
    "Dispatch must not claim a child with an unmatched launch title"
  );
  assert.equal(
    returned(
      pending,
      CallIdSchema.make("foreign"),
      undefined,
      "failed",
      endedAt,
      true
    ).seal,
    undefined
  );

  const withdrawn = returned(
    pending,
    call,
    undefined,
    "failed",
    endedAt,
    true
  ).seal;

  assert.ok(withdrawn);
  assert.deepEqual(
    withdrawn.children,
    [],
    "the matching failed launch must withdraw the pending run"
  );

  const running = claimed(pending, session, run.agent, launchTitle(run));
  assert.ok(running);
  assert.equal(running.children[0]?.session, session);
  assert.equal(running.children[0]?.status, "running");
  assert.equal(
    finished(
      running,
      SessionIdSchema.make("ses_foreign"),
      "completed",
      endedAt,
      "execution"
    ),
    undefined
  );

  const complete = finished(
    running,
    session,
    "completed",
    endedAt,
    "execution"
  );

  assert.ok(complete);
  assert.equal(complete.children[0]?.status, "completed");
  const resumedRun = resumed(complete, session);
  assert.ok(resumedRun);
  assert.equal(resumedRun.children[0]?.status, "running");
  const failed = finished(resumedRun, session, "failed", endedAt, "execution");
  assert.ok(failed);
  assert.equal(failed.children[0]?.status, "failed");

  for (const seal of [
    pending,
    withdrawn,
    running,
    complete,
    resumedRun,
    failed,
  ]) {
    assert.ok(Schema.is(Schema.toType(Seal))(seal));
  }
});
