import { createEffectActor } from "@xstate/effect";
import { Deferred, Effect, Exit, Option, Result, Schema, Stream } from "effect";
import type { EventFromLogic } from "xstate";

import type { SessionId } from "../../../platform/host-id.ts";
import type {
  Channel,
  RequestId,
  WriterCarryover,
} from "../../../platform/platform.ts";
import {
  asHook,
  beforeHookDeadline,
  KeyedActorFamily,
  RequestIdSchema,
  shipClaim,
} from "../../../platform/platform.ts";
import { ShipIdentity } from "../effect/identity.ts";
import { shipMachine } from "../machine/machine.ts";
import {
  awaitShipStopped,
  handoverOfWriter,
  writerReaders,
} from "../machine/selectors.ts";
import { HandoverSchema } from "../protocol.ts";
import { ShipWriter } from "../storage.ts";
import type { ShipStore } from "../storage.ts";

export const WriterHandoverText = Schema.fromJsonString(HandoverSchema);
const decodeHandover = Schema.decodeUnknownOption(WriterHandoverText);
const encodeHandover = Schema.encodeSync(WriterHandoverText);
const emptyHandover = HandoverSchema.make({ inbox: [], kinds: {} });

const shipHydration = (
  storage: Pick<ShipStore["Service"], "intent" | "load">,
  carryover: Pick<
    WriterCarryover["Service"],
    "leave" | "oweReconcile" | "takeLeft" | "takeReconcile"
  >
) =>
  Effect.gen(function* captureHydration() {
    const writer = yield* ShipWriter;
    const { run } = yield* ShipIdentity;

    return (sessionID: SessionId) =>
      Effect.gen(function* hydrate() {
        const key = shipClaim(sessionID);
        const { owned, ship } = yield* storage.load(sessionID);
        const intent = yield* storage.intent(sessionID);
        const text = yield* carryover.takeLeft(key);
        const left = Option.flatMap(Option.fromNullishOr(text), decodeHandover);

        const owed =
          (yield* carryover.takeReconcile(key)) ||
          (text !== undefined && Option.isNone(left));

        yield* Effect.addFinalizer(() => writer.landed(sessionID));

        const actor = yield* createEffectActor(shipMachine, {
          input: {
            attaching: Option.isSome(intent),
            handed: Option.getOrElse(left, () => emptyHandover),
            owed,
            owned,
            run,
            sessionID,
            ship,
          },
        });

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* leaveWriterHandover() {
            const { owesReconcile, payload } = handoverOfWriter(actor);

            if (payload.inbox.length || Object.keys(payload.kinds).length) {
              yield* carryover.leave(key, encodeHandover(payload));
            }

            if (owesReconcile) {
              yield* carryover.oweReconcile(key);
            }
          })
        );

        return actor;
      });
  });

export const registerWriters = (
  storage: Parameters<typeof shipHydration>[0],
  carryover: Parameters<typeof shipHydration>[1]
) =>
  Effect.gen(function* openShipWriters() {
    const hydrate = yield* shipHydration(storage, carryover);
    const family = yield* KeyedActorFamily;

    const actors = yield* family.register({
      ...writerReaders,
      cancel: (requestId) => ({ requestId, type: "cancel" as const }),
      claim: shipClaim,
      hydrate,
      yielding: () => ({ type: "YIELD" as const }),
    });

    const runsHere = (sessionID: SessionId) =>
      actors.actor(sessionID).pipe(Effect.map(Option.isSome));

    const wanted = (sessionID: SessionId) =>
      Effect.gen(function* ownsShipEvents() {
        return (
          (yield* runsHere(sessionID)) || (yield* storage.load(sessionID)).owned
        );
      });

    return {
      actors,
      runsHere,
      wanted,
    };
  });

type RegisteredWriters = Effect.Success<ReturnType<typeof registerWriters>>;

export type ShipWriters = RegisteredWriters &
  Readonly<Record<"deliver", ReturnType<typeof directDelivery>>>;

export type ShipEvent = EventFromLogic<typeof shipMachine>;

const DirectMissSchema = Schema.Literals(["Unheard", "Unanswered"]);
export const isUnheard = Schema.is(DirectMissSchema.pick(["Unheard"]));
const unheard = Result.fail(DirectMissSchema.make("Unheard"));
const unanswered = Result.fail(DirectMissSchema.make("Unanswered"));

export const directDelivery = (
  actors: Pick<RegisteredWriters["actors"], "actor" | "direct" | "observe">,
  epoch: string
) => {
  let sent = 0;

  return <A>(
    channel: Channel<A, never>,
    sessionID: SessionId,
    event: (requestId: RequestId) => ShipEvent
  ) => {
    sent += 1;
    const requestId = RequestIdSchema.make(`${epoch}:direct:${sent}`);

    return asHook(
      Effect.gen(function* deliverDirectly() {
        const reply = yield* channel.open(requestId);
        const message = event(requestId);

        const withinRemainingHookBudget = beforeHookDeadline(
          `the ship in ${sessionID}`
        );

        const brought = actors.observe(sessionID).pipe(
          Stream.take(1),
          Stream.runDrain,
          Effect.andThen(actors.direct(sessionID, message)),
          Effect.orElseSucceed(() => false)
        );

        const taken = yield* actors.direct(sessionID, message).pipe(
          Effect.flatMap((took) => (took ? Effect.succeed(true) : brought)),
          withinRemainingHookBudget,
          Effect.catchTag("HookDeadlinePassed", () => Effect.succeed(false))
        );

        if (!taken) {
          return unheard;
        }

        const stopped = Option.match(yield* actors.actor(sessionID), {
          onNone: () => Effect.succeed(unanswered),
          onSome: (actor) =>
            awaitShipStopped(actor).pipe(Effect.as(unanswered)),
        });

        return yield* Effect.raceFirst(
          Deferred.await(reply).pipe(
            Effect.map((exit) =>
              Exit.isSuccess(exit) ? Result.succeed(exit.value) : unanswered
            )
          ),
          stopped
        ).pipe(
          withinRemainingHookBudget,
          Effect.catchTag("HookDeadlinePassed", () =>
            Effect.succeed(unanswered)
          )
        );
      })
    ).pipe(Effect.ensuring(channel.forget(requestId)));
  };
};
