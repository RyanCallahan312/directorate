import {
  Cause,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Schema,
} from "effect";

import { Records } from "../../../records/records.ts";
import type { SealIdSchema } from "../../../seal/seal-id.ts";
import { shipStamp } from "../../review/review.ts";
import type { ShipId, ShipIdSchema } from "../../review/ship-link.ts";
import { causeMessage } from "../command.ts";

export const STAMP_DEADLINE = Duration.seconds(30);

export class StampUnanswered extends Schema.TaggedError<
  StampUnanswered,
  { readonly brand: unique symbol }
>()("StampUnanswered", { message: Schema.String }) {}

export class ReviewUnlinked extends Schema.TaggedError<
  ReviewUnlinked,
  { readonly brand: unique symbol }
>()("ReviewUnlinked", { message: Schema.String }) {}

const make = Effect.gen(function* makeShipStamp() {
  const store = yield* Records;
  const stampShip = yield* shipStamp;

  const stamped = (
    seal: typeof SealIdSchema.Type,
    ship: typeof ShipIdSchema.Type
  ) =>
    stampShip(seal, ship).pipe(
      Effect.timeoutOrElse({
        duration: STAMP_DEADLINE,
        orElse: () =>
          Effect.fail(
            new StampUnanswered({
              message: `The review did not record the ship within ${Duration.toSeconds(STAMP_DEADLINE)} seconds.`,
            })
          ),
      })
    );

  return {
    stampOf: (seal: typeof SealIdSchema.Type, ship: ShipId | undefined) =>
      (ship === undefined
        ? Effect.fail(
            new StampUnanswered({ message: "The ship is not this location's." })
          )
        : stamped(seal, ship).pipe(Effect.map(Option.some<ShipId | undefined>))
      ).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) =>
            store.find(seal).pipe(
              Effect.mapError(
                () => new StampUnanswered({ message: causeMessage(cause) })
              ),
              Effect.flatMap((found) => {
                if (found === undefined) {
                  return Effect.succeed(Option.none<ShipId | undefined>());
                }

                const storedStampStillUnknown = found.ship === undefined;

                return storedStampStillUnknown
                  ? Effect.fail(
                      new StampUnanswered({ message: causeMessage(cause) })
                    )
                  : Effect.succeedSome<ShipId | undefined>(found.ship);
              })
            )
        )
      ),
    stamped,
  };
});

export class ShipStamp extends Context.Service<
  ShipStamp,
  Effect.Success<typeof make>
>()("directorate/ShipStamp") {
  static readonly layer = Layer.effect(ShipStamp, make);
}
