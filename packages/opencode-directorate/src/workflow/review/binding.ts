import { createEffectActor } from "@xstate/effect";
import { Effect } from "effect";

import type { Actor } from "../../feature/agents/agent.ts";
import { ignore } from "../../platform/error.ts";
import type { SessionId } from "../../platform/host-id.ts";
import {
  bindingClaim,
  KeyedActorFamily,
  Mailroom,
} from "../../platform/platform.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { SessionMarkers } from "../../seal/seal.ts";
import {
  activationLatches,
  BindingCancellationLatches,
  BindingReplies,
  RetireReplacedReview,
} from "./binding/effects.ts";
import type { Abandon } from "./binding/effects.ts";
import { bindingMachine, writerReaders } from "./binding/machine.ts";
import type { SealInput } from "./binding/protocol.ts";

export const bindings = Effect.fnUntraced(function* bindings(abandon: Abandon) {
  const mailroom = yield* Mailroom;
  const markers = yield* SessionMarkers;
  const starts = yield* mailroom.channel<string, Error>();
  const latches = yield* activationLatches;

  const office = yield* (yield* KeyedActorFamily)
    .register({
      ...writerReaders,
      cancel: (requestId) => ({ requestId, type: "cancel" as const }),
      claim: bindingClaim,
      hydrate: (session: SessionId) =>
        createEffectActor(bindingMachine, { input: { session } }),
    })
    .pipe(
      Effect.provideService(BindingCancellationLatches, latches),
      Effect.provideService(BindingReplies, starts),
      Effect.provideService(RetireReplacedReview, abandon)
    );

  const clearMarker = (session: SessionId, seal: SealId) =>
    mailroom
      .detach(
        office.direct(session, { sealId: seal, type: "CLEAR_MARKER_IF" }).pipe(
          Effect.flatMap((served) =>
            served
              ? Effect.void
              : office.tell(session, {
                  sealId: seal,
                  type: "CLEAR_MARKER_IF" as const,
                })
          ),
          ignore(`could not clear the marker of ${session}`)
        )
      )
      .pipe(Effect.asVoid);

  yield* markers.clearWith(clearMarker);

  return {
    clearMarker,
    start: (actor: Actor, request: SealInput) =>
      office.ask(starts, actor.session, (requestId) => ({
        actor,
        request,
        requestId,
        type: "START" as const,
      })),
  };
});
