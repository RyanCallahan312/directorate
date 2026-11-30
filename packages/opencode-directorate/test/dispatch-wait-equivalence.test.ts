import assert from "node:assert/strict";
import { test } from "node:test";

import { DateTime } from "effect";

import {
  Dispatch,
  outstandingDispatches,
} from "../src/feature/dispatch/lifecycle.ts";
import {
  finishedSince,
  isWaitReady,
} from "../src/feature/dispatch/wait-summary.ts";
import { CallIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import { PhaseSchema } from "../src/workflow/review/window.ts";
import { bareSeal } from "./fixtures.ts";

test("wait observation equivalence over 10,000 fixed-seed committed child lists", () => {
  let seed = 3_023_165_217n;

  const sample = () => {
    seed = (seed * 1_664_525n + 1_013_904_223n) % 4_294_967_296n;

    return Number(seed / 131_072n);
  };

  const statuses = ["launching", "running", "completed", "failed"] as const;

  const run = () =>
    new Dispatch({
      agent: "directorate_auditor",
      call: CallIdSchema.make(`call-${sample() % 5}`),
      prompt: "",
      session: SessionIdSchema.make(`ses_wait-${sample() % 3}`),
      startedAt: DateTime.makeUnsafe(sample()),
      status: statuses[sample() % statuses.length] ?? "launching",
    });

  const children = () => Array.from({ length: sample() % 8 }, run);
  const phase = () => PhaseSchema.literals[sample() % 3] ?? "normal";

  for (let i = 0; i < 10_000; i += 1) {
    const waiting = outstandingDispatches(bareSeal({ children: children() }));

    const seal = bareSeal({
      children: children(),
      reportedAt: sample() % 7 ? undefined : DateTime.makeUnsafe(sample()),
    });

    const start = phase();
    const seen = { phase: phase(), seal };

    const still = new Set(outstandingDispatches(seal).map((x) => x.call));

    const oldEnded = seal.children.filter(
      (x) => waiting.some((w) => w.call === x.call) && !still.has(x.call)
    );

    const oldWake =
      seen.seal.reportedAt !== undefined ||
      seen.phase !== start ||
      oldEnded.length > 0;

    assert.deepEqual(finishedSince(waiting, seal), oldEnded, `case ${i}`);
    assert.equal(isWaitReady(waiting, start, seen), oldWake, `case ${i}`);
  }
});
