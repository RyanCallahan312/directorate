import assert from "node:assert/strict";
import { test } from "node:test";

import { DateTime } from "effect";
import { getInitialMicrosteps, getMicrosteps } from "xstate";

import { Dispatch } from "../../src/feature/dispatch/lifecycle.ts";
import { settlement } from "../../src/feature/dispatch/machine/machine.ts";
import { settlementRun } from "../../src/feature/dispatch/machine/selectors.ts";
import { CallIdSchema } from "../../src/platform/host-id.ts";

test("settlement restores each stored status without patching the run, and withdraws a rejected launch", () => {
  const at = DateTime.makeUnsafe(0);
  const call = CallIdSchema.make("pure-microsteps");

  const states = [
    ["launching", "dispatch-launching"],
    ["running", "dispatch-running"],
    ["completed", "dispatch-completed"],
    ["failed", "dispatch-failed"],
  ] as const;

  for (const [status, expected] of states) {
    const run = Dispatch.make({
      agent: "directorate_auditor",
      call,
      prompt: "",
      startedAt: at,
      status,
    });

    const steps = getInitialMicrosteps(settlement, { run });
    const last = steps.at(-1);
    assert.ok(last);
    const [restored, , transitions] = last;
    assert.deepEqual(
      transitions.flatMap(({ source, target }) =>
        (target ?? []).map((node) => [source.key, node.id])
      ),
      [["restoring", expected]],
      "restore chose the stored status"
    );
    assert.equal(settlementRun(restored), run);

    const done = getMicrosteps(settlement, restored, {
      call,
      endedAt: at,
      errored: true,
      outcome: "failed",
      session: undefined,
      type: "return",
    }).at(-1);

    assert.ok(done);

    if (status === "launching") {
      assert.equal(done[0].value, "withdrawn");
      assert.equal(settlementRun(done[0]), undefined);
    } else {
      assert.equal(settlementRun(done[0])?.status, "failed");
    }
  }
});
