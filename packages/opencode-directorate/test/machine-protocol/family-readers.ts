import { waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Effect, Schema } from "effect";
import type { AnyActorLogic, SnapshotFrom } from "xstate";

import type { RequestId } from "../../src/platform/mailroom/reply-channel.ts";

const active = Schema.is(Schema.Struct({ status: Schema.Literal("active") }));

export const readersFor = <L extends AnyActorLogic>(
  accepted: (snapshot: SnapshotFrom<L>) => RequestId | undefined,
  busy: (snapshot: SnapshotFrom<L>) => boolean
) => ({
  acceptedNow: (actor: EffectActor<L>) => accepted(actor.getSnapshot()),
  idle: (actor: EffectActor<L>) =>
    waitFor(actor, (snapshot) => !busy(snapshot)).pipe(
      Effect.catchTag("ActorStoppedError", () => Effect.void),
      Effect.asVoid
    ),
  quiet: (actor: EffectActor<L>) => !busy(actor.getSnapshot()),
  receipt: <E>(received: Effect.Effect<SnapshotFrom<L>, E>) =>
    received.pipe(
      Effect.map((snapshot) => ({
        accepted: accepted(snapshot),
        busy: busy(snapshot),
      }))
    ),
  running: (actor: EffectActor<L>) => active(actor.getSnapshot()),
});
