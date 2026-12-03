import assert from "node:assert/strict";
import { test } from "node:test";

import { initialTransition, transition } from "xstate";

import { RequestIdSchema } from "../../src/platform/reply-channel.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import {
  EnqueuedTrigger,
  JobSchema,
  SealedTrigger,
  SettledTrigger,
} from "../../src/workflow/ship/job.ts";
import type { TriggerSchema } from "../../src/workflow/ship/job.ts";
import { shipMachine } from "../../src/workflow/ship/machine/machine.ts";
import { route } from "../../src/workflow/ship/machine/route.ts";
import {
  ContextSchema,
  HeldWorkSchema,
} from "../../src/workflow/ship/protocol.ts";
import type { Context } from "../../src/workflow/ship/protocol.ts";
import { paused, ShipState } from "../../src/workflow/ship/state.ts";
import {
  foreign,
  freshShip,
  marker,
  sealId,
  shipChild,
  shipInput,
  waiting,
  withPlan,
} from "../machine-routing/ship-fixture.ts";

const requestId = RequestIdSchema.make("live-routing");
const at = EpochMillis.make(0);

const readJob = (
  ship: ShipState,
  trigger: typeof TriggerSchema.Type,
  kinds: Context["kinds"] = {},
  owned = true
) => {
  const [initial] = initialTransition(shipMachine, shipInput(ship));

  const job = JobSchema.make({
    inquired: false,
    kind: "hook",
    label: "route",
    requestId,
    trigger,
  });

  const context = ContextSchema.make({
    ...initial.context,
    kinds,
    owned,
    work: HeldWorkSchema.cases.Held.make({ job }),
  });

  const result = route(context, {
    attaching: undefined,
    now: EpochMillis.make(10),
    owned,
    session: undefined,
    ship,
  });

  assert.ok("decision" in result);

  return result;
};

test("Ship acknowledges enqueue while the job still waits behind a held load", () => {
  const [initial] = initialTransition(shipMachine, shipInput(waiting));

  const [loading] = transition(shipMachine, initial, {
    requestId: RequestIdSchema.make("held-move"),
    type: "MOVED",
  });

  const [admitted, actions] = transition(shipMachine, loading, {
    id: foreign,
    kind: "user",
    requestId,
    type: "ENQUEUED",
  });

  assert.ok(
    loading.matches({ live: { progress: { preemptible: "loading" } } })
  );
  assert.equal(admitted.context.accepted, requestId);
  assert.deepEqual(
    admitted.context.inbox.map((job) => job.requestId),
    [requestId]
  );
  assert.equal(admitted.context.work, loading.context.work);
  assert.deepEqual(admitted.context.kinds, {});
  assert.equal(actions.length, 0, "held enqueue must not emit actions");
});

test("Ship indexes a locally running ship's queued kinds by exact ID", () => {
  const enqueue = EnqueuedTrigger.make({ id: foreign, kind: "user" });
  const own = readJob(waiting, enqueue, { [marker]: "user" });

  assert.equal(own.decision.intent, "Answer");
  assert.deepEqual(own.context.kinds, { [foreign]: "user", [marker]: "user" });
  assert.deepEqual(readJob(waiting, enqueue, {}, false).context.kinds, {});
  assert.deepEqual(readJob(paused(waiting, "hold"), enqueue).context.kinds, {});

  const child = readJob(
    waiting,
    EnqueuedTrigger.make({ id: foreign, kind: { child: shipChild } })
  );

  assert.equal(child.decision.intent, "CommitWrite");
  assert.deepEqual(child.context.kinds, { [foreign]: { child: shipChild } });
  assert.deepEqual(child.decision.input.write.notices, {
    [foreign]: shipChild,
  });
});

test("Ship settles its exact input on an owned paused ship before looking at the kind cache", () => {
  const pending = paused(waiting, "hold");
  const delivery = SettledTrigger.make({ at, delivered: true, id: marker });
  const kinds = { [foreign]: "user", [marker]: { child: shipChild } } as const;
  const remote = readJob(pending, delivery, kinds, false);
  const local = readJob(pending, delivery, kinds);

  assert.equal(remote.decision.intent, "Answer");
  assert.deepEqual(remote.context.kinds, kinds);
  assert.equal(local.decision.intent, "CommitWrite");
  assert.deepEqual(local.context.kinds, { [foreign]: "user" });

  const { write } = local.decision.input;
  assert.deepEqual(write.inbox, { deliveredAt: at, id: marker });
  assert.equal(write.origin, marker);
  assert.equal(write.status, "paused");

  const lateCancel = readJob(
    write,
    SettledTrigger.make({ at, delivered: false, id: marker }),
    kinds
  );

  assert.equal(lateCancel.decision.intent, "Answer");
  assert.deepEqual(lateCancel.context.kinds, { [foreign]: "user" });

  const planned = readJob(withPlan, delivery, kinds);

  assert.equal(planned.decision.intent, "CheckCheckpoint");
  assert.equal(planned.decision.input.at, at);
  assert.equal(planned.decision.input.id, marker);
  assert.deepEqual(planned.context.kinds, { [foreign]: "user" });
  assert.equal(
    readJob(withPlan, SettledTrigger.make({ at, delivered: true, id: foreign }))
      .decision.intent,
    "ClassifyDelivery"
  );
});

test("Ship pauses on a correctly addressed kickoff seal whose scope does not match", () => {
  const ship = ShipState.make({ ...freshShip, request: "--scope local" });

  const kickoff = (scope: SealedTrigger["scope"]) =>
    SealedTrigger.make({ scope, seal: sealId, ship: ship.id });

  for (const scope of ["branch", undefined] as const) {
    const mismatch = readJob(ship, kickoff(scope));

    assert.equal(mismatch.decision.intent, "CommitWrite");
    assert.equal(mismatch.decision.input.write.status, "paused");
    assert.deepEqual(mismatch.decision.input.write.chain, []);
  }

  const match = readJob(ship, kickoff("local"));

  assert.equal(match.decision.intent, "AttachSeal");
  assert.deepEqual(match.decision.input.write.chain, [sealId]);
});
