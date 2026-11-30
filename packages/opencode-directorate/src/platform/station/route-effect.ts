import { Location } from "@opencode/schema/location";
import { createEffectLogic } from "@xstate/effect";
import { DateTime, Effect, Option, Schema } from "effect";

import { firstHearing } from "../heard.ts";
import { SessionIdSchema } from "../host-id.ts";
import { hostLocationKey } from "../host-record.ts";
import { SessionHints } from "../session-hints.ts";
import { StationTap } from "./duties.ts";
import {
  continueTap,
  drainLocation,
  RoutedItemSchema,
  RouteItemSchema,
} from "./protocol.ts";
import { replay, replayUntil } from "./replay.ts";
import { StreamItems } from "./stream-items.ts";
import { applyReviewShare, shared } from "./tap-shares.ts";
import { superseded } from "./taps.ts";

const decodeCreated = Schema.decodeUnknownOption(
  Schema.Struct({
    data: Schema.Struct({
      parentID: SessionIdSchema,
      sessionID: SessionIdSchema,
    }),
    type: Schema.Literal("session.created"),
  })
);

const decodeDeleted = Schema.decodeUnknownOption(
  Schema.Struct({
    data: Schema.Struct({ sessionID: SessionIdSchema }),
    type: Schema.Literal("session.deleted"),
  })
);

const decodeShutdown = Schema.decodeUnknownOption(
  Schema.Struct({
    location: Schema.optional(Location.Ref),
    type: Schema.Literal("location.shutdown"),
  })
);

const decodeId = Schema.decodeUnknownOption(
  Schema.Struct({ id: Schema.String })
);

export const routeLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* route() {
      const duties = yield* StationTap;
      const hints = yield* SessionHints;
      const items = yield* StreamItems;

      const found = items.eventAt(input.item);

      if (Option.isNone(found)) {
        return continueTap;
      }

      const event = found.value;
      const created = decodeCreated(event);

      if (Option.isSome(created)) {
        yield* hints.hintParent(
          created.value.data.sessionID,
          created.value.data.parentID
        );
      }

      const shutdown = decodeShutdown(event);

      if (Option.isSome(shutdown)) {
        const named = shutdown.value.location;

        return named === undefined || hostLocationKey(named) === input.location
          ? drainLocation
          : continueTap;
      }

      if (superseded(input.location, input.activation)) {
        return continueTap;
      }

      yield* replay(
        input.location,
        replayUntil(input.window, yield* DateTime.now)
      );

      const id = decodeId(event);

      if (Option.isSome(id) && !firstHearing(id.value.id)) {
        return continueTap;
      }

      yield* shared("ship", event, duties.hear(event));
      yield* shared("review", event, applyReviewShare(event, input.location));

      const deleted = decodeDeleted(event);

      if (Option.isSome(deleted)) {
        yield* hints.dropParentHint(deleted.value.data.sessionID);
      }

      return continueTap;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "[directorate] could not handle a session event",
          cause
        ).pipe(Effect.as(continueTap))
      ),
      Effect.map((verdict) => ({ item: input.item, verdict }))
    ),
  schemas: { input: RouteItemSchema, output: RoutedItemSchema },
});
