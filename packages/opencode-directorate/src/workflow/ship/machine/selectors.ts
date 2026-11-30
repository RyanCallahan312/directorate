import { waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Effect, Schema } from "effect";
import type { SnapshotFrom } from "xstate";

import { isHookJob, JobSchema } from "../logic.ts";
import type { Handover } from "../protocol.ts";
import type { shipMachine } from "./machine.ts";

type ShipSnapshot = SnapshotFrom<typeof shipMachine>;

export const acceptedRequest = (snapshot: ShipSnapshot) =>
  snapshot.context.accepted;

export const isBusy = (snapshot: ShipSnapshot) => snapshot.hasTag("busy");

export const committedShip = (snapshot: ShipSnapshot) => snapshot.context.ship;

/**
 * The jobs a ship leaves its next writer as it stops, which that writer takes up as its own: host events and hooks, with
 * no caller. The inbox, and, when the ship was stopped while still reading the stored ship for the job in hand
 * (`unstarted`: nothing of it written yet), that job first.
 */
export const handover = (snapshot: ShipSnapshot) => {
  const { inbox, job, kinds } = snapshot.context;

  const unstarted = snapshot.matches({
    live: { progress: { preemptible: "loading" } },
  });

  const payload = {
    inbox: [...(unstarted && job !== undefined ? [job] : []), ...inbox].flatMap(
      (waiting) =>
        isHookJob(waiting.kind)
          ? [
              JobSchema.make({
                inquired: waiting.inquired,
                kind: waiting.kind,
                label: waiting.label,
                trigger: waiting.trigger,
              }),
            ]
          : []
    ),
    kinds,
  } satisfies Handover;

  return { owesReconcile: job !== undefined && !unstarted, payload };
};

export const handoverOfWriter = (actor: EffectActor<typeof shipMachine>) =>
  handover(actor.getSnapshot());

export const awaitShipStopped = (actor: EffectActor<typeof shipMachine>) =>
  waitFor(actor, () => false).pipe(Effect.ignore);

const active = Schema.is(Schema.Struct({ status: Schema.Literal("active") }));
const quiet = (snapshot: SnapshotFrom<typeof shipMachine>) => !isBusy(snapshot);

const accepted = (snapshot: SnapshotFrom<typeof shipMachine>) =>
  acceptedRequest(snapshot);

export const writerReaders = {
  acceptedNow: (actor: EffectActor<typeof shipMachine>) =>
    accepted(actor.getSnapshot()),
  idle: (actor: EffectActor<typeof shipMachine>) =>
    waitFor(actor, quiet).pipe(
      Effect.catchTag("ActorStoppedError", () => Effect.void),
      Effect.asVoid
    ),
  quiet: (actor: EffectActor<typeof shipMachine>) => quiet(actor.getSnapshot()),
  receipt: <E>(received: Effect.Effect<SnapshotFrom<typeof shipMachine>, E>) =>
    received.pipe(
      Effect.map((snapshot) => ({
        accepted: accepted(snapshot),
        busy: !quiet(snapshot),
      }))
    ),
  running: (actor: EffectActor<typeof shipMachine>) =>
    active(actor.getSnapshot()),
};
