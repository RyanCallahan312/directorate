import { waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Effect, Schema } from "effect";
import type { SnapshotFrom } from "xstate";

import type { reviewMachine } from "../actor.ts";

const active = Schema.is(Schema.Struct({ status: Schema.Literal("active") }));

const quiet = (snapshot: SnapshotFrom<typeof reviewMachine>) =>
  !snapshot.hasTag("busy");

const accepted = (snapshot: SnapshotFrom<typeof reviewMachine>) =>
  snapshot.context.accepted;

export const writerReaders = {
  acceptedNow: (actor: EffectActor<typeof reviewMachine>) =>
    accepted(actor.getSnapshot()),
  idle: (actor: EffectActor<typeof reviewMachine>) =>
    waitFor(actor, quiet).pipe(
      Effect.catchTag("ActorStoppedError", () => Effect.void),
      Effect.asVoid
    ),
  quiet: (actor: EffectActor<typeof reviewMachine>) =>
    quiet(actor.getSnapshot()),
  receipt: <E>(
    received: Effect.Effect<SnapshotFrom<typeof reviewMachine>, E>
  ) =>
    received.pipe(
      Effect.map((snapshot) => ({
        accepted: accepted(snapshot),
        busy: !quiet(snapshot),
      }))
    ),
  running: (actor: EffectActor<typeof reviewMachine>) =>
    active(actor.getSnapshot()),
};

export const committedSeal = (snapshot: SnapshotFrom<typeof reviewMachine>) =>
  snapshot.context.seal;

export const writerPresent = (_snapshot: SnapshotFrom<typeof reviewMachine>) =>
  true;

export const heldVersion = (actor: EffectActor<typeof reviewMachine>) =>
  actor.getSnapshot().context.version;
