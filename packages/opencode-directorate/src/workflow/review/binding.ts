import type { Location } from "@opencode/schema/location";
import { createEffectActor } from "@xstate/effect";
import { Deferred, Effect, Option, Stream } from "effect";

import type { Actor } from "../../feature/agents/agent.ts";
import { ignore } from "../../platform/error.ts";
import type { SessionId } from "../../platform/host-id.ts";
import {
  bindingClaim,
  Host,
  hostLocationKey,
  KeyedActorFamily,
  Mailroom,
} from "../../platform/platform.ts";
import { Records } from "../../records/records.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { ReviewReconciliation, SessionMarkers } from "../../seal/seal.ts";
import {
  activationLatches,
  BindingCancellationLatches,
} from "./binding/cancellation-latches.ts";
import type { BindingIntent } from "./binding/intent.ts";
import { bindingIntents } from "./binding/intent.ts";
import { bindingMachine } from "./binding/machine/machine.ts";
import { bindingQuiet, writerReaders } from "./binding/machine/selectors.ts";
import {
  BindingReplies,
  DetachedBindingMarker,
  NotifySealedShip,
  RetireReplacedReview,
} from "./binding/ports.ts";
import type { AutoReporter, Sealed } from "./binding/ports.ts";
import type { SealInput } from "./binding/protocol.ts";

export { bindingMachine } from "./binding/machine/machine.ts";

export { SealInputSchema } from "./binding/protocol.ts";

export type { AutoReporter, Sealed } from "./binding/ports.ts";

type MarkerTeller = DetachedBindingMarker["Service"]["clearMarker"];

const warnRecoveryFailure = (session: SessionId) =>
  ignore(`could not repair the pending binding of ${session}`, "Warn");

const eligibleBootIntents = Effect.fnUntraced(function* eligibleBootIntents(
  location: Location.Ref,
  isHome: ReviewReconciliation["Service"]["isHome"]
) {
  const store = yield* Records;
  const pending = yield* bindingIntents;

  const legacyHome = Effect.fnUntraced(function* legacyHome(
    intent: BindingIntent
  ) {
    const belongsHere = yield* isHome;

    const named = yield* Effect.forEach(
      [
        intent.proposed,
        ...Option.toArray(Option.fromNullishOr(intent.priorSeal)),
      ],
      store.find
    );

    return named.some((seal) => seal !== undefined && belongsHere(seal));
  });

  const isHomeIntent = (intent: BindingIntent) => {
    if (intent.location !== undefined) {
      return Effect.succeed(intent.location === hostLocationKey(location));
    }

    return legacyHome(intent);
  };

  return (recover: (session: SessionId) => Effect.Effect<void>) =>
    pending.all.pipe(
      Effect.flatMap((sessions) =>
        Effect.forEach(
          sessions,
          (session) =>
            pending.load(session).pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.void,
                  onSome: (intent) =>
                    isHomeIntent(intent).pipe(
                      Effect.flatMap((home) =>
                        home ? recover(session) : Effect.void
                      )
                    ),
                })
              )
            ),
          { discard: true }
        )
      )
    );
});

export const bindings = Effect.fnUntraced(function* bindings(
  autoReport: AutoReporter,
  sealed: Sealed
) {
  const mailroom = yield* Mailroom;
  const recovery = yield* ReviewReconciliation;
  const markers = yield* SessionMarkers;
  const { location } = yield* Host;
  const starts = yield* mailroom.channel<string, Error>();
  const bootRecover = yield* eligibleBootIntents(location, recovery.isHome);

  const teller = yield* Deferred.make<MarkerTeller>();

  const clearMarker = (session: SessionId, seal: SealId) =>
    mailroom
      .detach(
        Effect.flatMap(Deferred.await(teller), (tell) => tell(session, seal))
      )
      .pipe(Effect.asVoid);

  const latches = yield* activationLatches;

  const office = yield* (yield* KeyedActorFamily)
    .register({
      ...writerReaders,
      cancel: (requestId) => ({ requestId, type: "cancel" as const }),
      claim: bindingClaim,
      hydrate: (session: SessionId) =>
        createEffectActor(bindingMachine, { input: { session } }),
      yielding: () => ({ type: "YIELD" as const }),
    })
    .pipe(
      Effect.provideService(BindingCancellationLatches, latches),
      Effect.provideService(BindingReplies, starts),
      Effect.provideService(RetireReplacedReview, autoReport),
      Effect.provideService(NotifySealedShip, sealed),
      Effect.provideService(DetachedBindingMarker, { clearMarker })
    );

  yield* Deferred.succeed(teller, (session, seal) =>
    office
      .tell(session, { sealId: seal, type: "CLEAR_MARKER_IF" as const })
      .pipe(ignore(`could not clear the marker of ${session}`))
  );

  yield* markers.clearWith(clearMarker);

  const recovered = (session: SessionId) =>
    office
      .observe(session)
      .pipe(
        Stream.takeUntil(bindingQuiet),
        Stream.runDrain,
        warnRecoveryFailure(session)
      );

  return {
    repairPendingIntents: bootRecover(recovered),
    start: (actor: Actor, request: SealInput) =>
      office.ask(starts, actor.session, (requestId) => ({
        actor,
        request,
        requestId,
        type: "START" as const,
      })),
  };
});
