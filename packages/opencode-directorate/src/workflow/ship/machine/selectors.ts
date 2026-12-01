import { waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Effect, Schema } from "effect";
import type { AnyMachineSnapshot, SnapshotFrom } from "xstate";

import { isHookJob, JobSchema } from "../job.ts";
import { jobInHand } from "../protocol.ts";
import type { Handover } from "../protocol.ts";
import type { shipMachine } from "./machine.ts";

type ShipSnapshot = SnapshotFrom<typeof shipMachine>;

export const acceptedRequest = (snapshot: ShipSnapshot) =>
  snapshot.context.accepted;

export const isBusy = (snapshot: ShipSnapshot) => snapshot.hasTag("busy");

export const isSubmitting = (snapshot: Pick<AnyMachineSnapshot, "hasTag">) =>
  snapshot.hasTag("submitting");

export const isWriterSubmitting = (
  actor: Record<"getSnapshot", () => Parameters<typeof isSubmitting>[0]>
): boolean => isSubmitting(actor.getSnapshot());

export const committedShip = (snapshot: ShipSnapshot) => snapshot.context.ship;

export const heldJobOf = (snapshot: ShipSnapshot) =>
  jobInHand(snapshot.context.work);

export const handover = (snapshot: ShipSnapshot) => {
  const { inbox, kinds } = snapshot.context;
  const job = heldJobOf(snapshot);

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
