// The handoff's reconciliation, decided from evidence alone: a sweep makes up for this instance's own missed callbacks
// only once a turn has settled long enough for them to have come, and never resends an admission it cannot confirm.
import assert from "node:assert/strict";
import { test } from "node:test";

import { MessageIdSchema } from "../src/platform/host-id.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { ShipIdSchema } from "../src/workflow/review/ship-link.ts";
import { reconciliation } from "../src/workflow/ship/handoff.ts";
import { FixStep, ShipState } from "../src/workflow/ship/state.ts";

const SEAL = SealIdSchema.make("directorate-20260101000000-aaaaaa");

const NOW = 1_000_000;

const active = ShipState.make({
  boot: "boot-1",
  chain: [SEAL],
  id: ShipIdSchema.make("8e651aab-1f61-43d4-8a2d-9890bdb86d2b"),
  inbox: { deliveredAt: 5, id: MessageIdSchema.make("msg_input") },
  location: "/repo",
  origin: MessageIdSchema.make("msg_input"),
  pid: 42,
  reason: "Fixing round 1.",
  request: "--scope branch",
  reviewsAtResume: 0,
  rounds: 1,
  startedAt: 1,
  status: "active",
  step: FixStep.make({ seal: SEAL }),
});

/** What a sweep by the instance in `boot` does next, once the host's session went idle at `settledAt`. */
const swept = (boot: string, settledAt: number, ship = active) =>
  reconciliation(ship, boot, { idle: true, relocated: false, settledAt }, NOW);

test("a sweep leaves a turn that only just settled to the instance's own callbacks, then reads the history", () => {
  assert.equal(swept("boot-1", NOW - 2000), "wait");
  assert.equal(swept("boot-1", NOW - 20_000), "prove");
});

test("a prior instance's ship is reconciled at once: no callback of its own is on its way", () => {
  assert.equal(swept("boot-2", NOW - 2000), "prove");
});

test("a sweep waits on a running turn, pauses a moved session, and confirms an uncertain admission instead of resending it", () => {
  assert.equal(
    reconciliation(active, "boot-2", { idle: false, relocated: false }, NOW),
    "wait"
  );
  assert.equal(
    reconciliation(active, "boot-1", { idle: false, relocated: true }, NOW),
    "relocated"
  );
  assert.equal(
    swept(
      "boot-2",
      NOW - 20_000,
      ShipState.make({ ...active, admitting: true })
    ),
    "confirm"
  );
});
