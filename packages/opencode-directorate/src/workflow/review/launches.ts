import { sendAndAwait } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Effect, Option } from "effect";

import { isLaunching } from "../../feature/dispatch/lifecycle.ts";
import type { CallId, SessionId } from "../../platform/host-id.ts";
import { IO_CONCURRENCY } from "../../platform/platform.ts";
import type {
  RequestId,
  SessionHints,
  WriterClaims,
} from "../../platform/platform.ts";
import type { Records } from "../../records/records.ts";
import type { SealId } from "../../seal/seal-id.ts";
import type { reviewMachine } from "./machine/machine.ts";
import {
  hasLaunchesOf,
  liveReviewLaunches,
  tookOriginFrom,
} from "./machine/selectors.ts";

type ReviewActor = EffectActor<typeof reviewMachine>;

type LocalLaunches = Option.Option.Value<ReturnType<typeof liveReviewLaunches>>;

const launchesBy =
  (
    runningLaunches: Effect.Effect<LocalLaunches[]>,
    claims: WriterClaims["Service"],
    store: Records["Service"]
  ) =>
  (parent: SessionId) =>
    Effect.gen(function* openLaunches() {
      const reviews = yield* runningLaunches;

      const liveLaunchesByParent = reviews.flatMap(({ id, launches }) =>
        launches.some((launching) => launching.parent === parent) ? [id] : []
      );

      const runningHere = new Set(reviews.map(({ id }) => id));

      const claimedWithoutLocalActor = [...(yield* claims.claimedSeals)].filter(
        (id) => !runningHere.has(id)
      );

      const storedLaunchesByParent = yield* Effect.forEach(
        claimedWithoutLocalActor,
        (id) =>
          store.find(id).pipe(
            Effect.map((seal) =>
              seal?.ownerSession === parent && seal.children.some(isLaunching)
                ? [id]
                : []
            ),
            Effect.orElseSucceed(() => [])
          ),
        { concurrency: IO_CONCURRENCY }
      );

      return new Set([
        ...liveLaunchesByParent,
        ...storedLaunchesByParent.flat(),
      ]);
    });

const takeOrigin =
  (
    runningLaunches: Effect.Effect<LocalLaunches[]>,
    hints: SessionHints["Service"],
    running: (id: SealId) => Effect.Effect<ReviewActor | undefined>,
    nextRequest: (kind: string) => RequestId
  ) =>
  (call: CallId) =>
    Effect.gen(function* take() {
      const reviews = yield* runningLaunches;
      const hinted = yield* hints.takeLaunchHint(call);

      const sealId = reviews.find(({ launches }) =>
        launches.some((launching) => launching.call === call)
      )?.id;

      if (sealId === undefined) {
        return Option.getOrUndefined(hinted)?.seal;
      }

      const requestId = nextRequest("origin");
      const actor = yield* running(sealId);

      if (actor === undefined) {
        return;
      }

      const took = yield* tookOriginFrom(
        sendAndAwait(actor, { call, requestId, type: "TAKE_ORIGIN" }),
        requestId
      );

      return took ? sealId : undefined;
    });

export const reviewLaunches = (
  keys: Effect.Effect<SealId[]>,
  actorOf: (id: SealId) => Effect.Effect<Option.Option<ReviewActor>>,
  claims: WriterClaims["Service"],
  hints: SessionHints["Service"],
  store: Records["Service"],
  nextRequest: (kind: string) => RequestId
) => {
  const running = (id: SealId) =>
    actorOf(id).pipe(Effect.map(Option.getOrUndefined));

  const runningLaunches = Effect.gen(function* runningLaunches() {
    const actors = yield* Effect.forEach(yield* keys, actorOf, {
      concurrency: "unbounded",
    });

    return actors.flatMap((actor) =>
      actor.pipe(Option.flatMap(liveReviewLaunches), Option.toArray)
    );
  });

  const launch = (call: CallId, seal: SealId, parent: SessionId) =>
    hints.hintLaunch(call, seal, parent).pipe(
      Effect.andThen(
        Effect.gen(function* notifyLocalLaunch() {
          const actor = yield* running(seal);

          if (actor !== undefined) {
            yield* sendAndAwait(actor, { call, parent, type: "LAUNCH" }).pipe(
              Effect.option
            );
          }
        })
      )
    );

  const lingering = (sealId: SealId) =>
    running(sealId).pipe(
      Effect.map((actor) => actor !== undefined && hasLaunchesOf(actor))
    );

  return {
    launch,
    launchesBy: launchesBy(runningLaunches, claims, store),
    lingering,
    takeOrigin: takeOrigin(runningLaunches, hints, running, nextRequest),
  };
};
