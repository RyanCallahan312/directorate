import { waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Effect, Option, Predicate, Schema } from "effect";
import type { SnapshotFrom, StateValue } from "xstate";

import type { RequestId } from "#platform/platform.ts";
import { holds } from "#review/machine/context.ts";
import type { reviewMachine } from "#review/machine/machine.ts";

export const activeReviewSnapshot = Schema.is(
  Schema.Struct({ status: Schema.Literal("active") })
);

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
    activeReviewSnapshot(actor.getSnapshot()),
};

export const committedSeal = (snapshot: SnapshotFrom<typeof reviewMachine>) =>
  holds(snapshot.context) ? snapshot.context.holding.seal : undefined;

export const writerPresent = (_snapshot: SnapshotFrom<typeof reviewMachine>) =>
  true;

export const heldVersion = (actor: EffectActor<typeof reviewMachine>) => {
  const { context } = actor.getSnapshot();

  return holds(context) ? context.holding.version : undefined;
};

export const awaitReviewStopped = (actor: EffectActor<typeof reviewMachine>) =>
  waitFor(actor, () => false).pipe(Effect.ignore);

export const liveReviewLaunches = (
  actor: EffectActor<typeof reviewMachine>
) => {
  const snapshot = actor.getSnapshot();

  return activeReviewSnapshot(snapshot)
    ? Option.some({
        id: snapshot.context.id,
        launches: snapshot.context.launches,
      })
    : Option.none();
};

export const hasLaunchesOf = (actor: EffectActor<typeof reviewMachine>) =>
  actor.getSnapshot().context.launches.length > 0;

export const tookOriginFrom = <E>(
  received: Effect.Effect<SnapshotFrom<typeof reviewMachine>, E>,
  requestId: RequestId
) =>
  received.pipe(
    Effect.option,
    Effect.map(
      Option.exists((snapshot) => snapshot.context.taken.includes(requestId))
    )
  );

const leafPaths = (value: StateValue, prefix = ""): string[] =>
  Predicate.isString(value)
    ? [`${prefix}${value}`]
    : Object.entries(value).flatMap(([key, inner]) =>
        inner === undefined ? [] : leafPaths(inner, `${prefix}${key}.`)
      );

export const activeStatePaths = (
  snapshot: SnapshotFrom<typeof reviewMachine>
) => leafPaths(snapshot.value);

export const announced = (snapshot: SnapshotFrom<typeof reviewMachine>) => ({
  seal: committedSeal(snapshot),
  window: activeStatePaths(snapshot).find((at) =>
    at.startsWith("open.window.")
  ),
});

export const sameAnnouncement = (
  a: ReturnType<typeof announced>,
  b: ReturnType<typeof announced>
) => a.seal === b.seal && a.window === b.window;
