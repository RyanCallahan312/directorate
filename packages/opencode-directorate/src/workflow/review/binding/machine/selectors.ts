import { waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Effect, Schema } from "effect";
import type { SnapshotFrom } from "xstate";

import type { bindingMachine } from "./machine.ts";

const active = Schema.is(Schema.Struct({ status: Schema.Literal("active") }));

export const bindingQuiet = (snapshot: SnapshotFrom<typeof bindingMachine>) =>
  !snapshot.hasTag("busy");

const accepted = (snapshot: SnapshotFrom<typeof bindingMachine>) =>
  snapshot.context.accepted;

export const writerReaders = {
  acceptedNow: (actor: EffectActor<typeof bindingMachine>) =>
    accepted(actor.getSnapshot()),
  idle: (actor: EffectActor<typeof bindingMachine>) =>
    waitFor(actor, bindingQuiet).pipe(
      Effect.catchTag("ActorStoppedError", () => Effect.void),
      Effect.asVoid
    ),
  quiet: (actor: EffectActor<typeof bindingMachine>) =>
    bindingQuiet(actor.getSnapshot()),
  receipt: <E>(
    received: Effect.Effect<SnapshotFrom<typeof bindingMachine>, E>
  ) =>
    received.pipe(
      Effect.map((snapshot) => ({
        accepted: accepted(snapshot),
        busy: !bindingQuiet(snapshot),
      }))
    ),
  running: (actor: EffectActor<typeof bindingMachine>) =>
    active(actor.getSnapshot()),
};
