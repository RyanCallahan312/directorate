import { Location } from "@opencode/schema/location";
import { createEffectLogic } from "@xstate/effect";
import { Effect, Option, Schema } from "effect";

import { SessionHints } from "#platform/claims/session-hints.ts";
import { warnUnlessInterrupted } from "#platform/error.ts";
import { SessionIdSchema } from "#platform/host-id.ts";
import { hostLocationKey } from "#platform/host/records.ts";
import { StationTap } from "#platform/station/duties.ts";
import { firstHearing } from "#platform/station/heard.ts";
import {
  continueTap,
  drainLocation,
  RoutedItemSchema,
  RouteItemSchema,
  SHARE_DEADLINE,
} from "#platform/station/protocol.ts";
import { StreamItems } from "#platform/station/stream-items.ts";
import { superseded } from "#platform/station/taps.ts";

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

const decodeId = Schema.decodeUnknownOption(
  Schema.Struct({ id: Schema.String })
);

const decodeShutdown = Schema.decodeUnknownOption(
  Schema.Struct({
    location: Schema.optional(Location.Ref),
    type: Schema.Literal("location.shutdown"),
  })
);

export const routeLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* route() {
      const duties = yield* StationTap;
      const hints = yield* SessionHints;
      const items = yield* StreamItems;

      if (superseded(input.location, input.activation)) {
        return continueTap;
      }

      const found = yield* items.eventAt(input.item);

      if (Option.isNone(found)) {
        return continueTap;
      }

      const event = found.value;
      const shutdown = decodeShutdown(event);

      if (
        Option.exists(
          shutdown,
          ({ location }) =>
            location !== undefined &&
            hostLocationKey(location) !== input.location
        ) ||
        Option.exists(decodeId(event), ({ id }) => !firstHearing(id))
      ) {
        return continueTap;
      }

      if (Option.isSome(shutdown)) {
        return drainLocation;
      }

      const created = decodeCreated(event);

      if (Option.isSome(created)) {
        yield* hints.hintParent(
          created.value.data.sessionID,
          created.value.data.parentID
        );
      }

      const deleted = decodeDeleted(event);

      if (Option.isSome(deleted)) {
        yield* hints.dropParentHint(deleted.value.data.sessionID);
      }

      yield* Effect.suspend(() => duties.applyEvent(event)).pipe(
        Effect.timeout(SHARE_DEADLINE),
        warnUnlessInterrupted(`could not handle ${event.type} event`)
      );

      return continueTap;
    }).pipe(Effect.map((outcome) => ({ item: input.item, outcome }))),
  schemas: { input: RouteItemSchema, output: RoutedItemSchema },
});
