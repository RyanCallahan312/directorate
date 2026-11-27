// The handoff machine's reconciliation, decided from evidence alone: a sweep makes up for this instance's own missed
// callbacks only once a turn has settled long enough for them to have come.
import assert from "node:assert/strict";
import { test } from "node:test";

import { MessageIdSchema } from "../src/platform/host-id.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { ShipIdSchema } from "../src/workflow/review/ship-link.ts";
import {
  continued,
  handOff,
  isAsk,
  NeedSchema,
  writeOf,
} from "../src/workflow/ship/handoff.ts";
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

const isProof = NeedSchema.isAnyOf(["Proof"]);

/** What a sweep by the instance in `boot` asks next, once the host's session went idle at `settledAt`. */
const swept = (boot: string, settledAt: number) => {
  const asked = handOff(
    active,
    { boot, pid: 42 },
    { at: NOW, failed: undefined, type: "reconcile" }
  );

  assert.ok(isAsk(asked.context.verdict));

  return continued(asked, {
    idle: true,
    relocated: false,
    settledAt,
    type: "session",
  });
};

test("a sweep leaves a turn that only just settled to the instance's own callbacks, then reads the history", () => {
  const fresh = swept("boot-1", NOW - 2000);

  assert.ok(fresh);
  assert.ok(!isAsk(fresh.context.verdict));
  assert.equal(writeOf(fresh), undefined);

  const settled = swept("boot-1", NOW - 20_000);
  const asks = settled?.context.verdict;

  assert.ok(asks && isAsk(asks) && isProof(asks.need));
});

test("a prior instance's ship is reconciled at once: no callback of its own is on its way", () => {
  const asks = swept("boot-2", NOW - 2000)?.context.verdict;

  assert.ok(asks && isAsk(asks) && isProof(asks.need));
});
