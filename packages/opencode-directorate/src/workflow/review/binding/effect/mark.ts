import { createEffectLogic } from "@xstate/effect";
import { Effect, Option } from "effect";

import { SessionHints } from "../../../../platform/platform.ts";
import {
  SessionMarkers as BureauSessionMarkers,
  SessionRouting,
} from "../../../../seal/seal.ts";
import { ReviewBureau } from "../../bureau.ts";
import { PendingChangeSchema } from "../intent.ts";
import { DetachedBindingMarker } from "../ports.ts";
import {
  CommittedBindingSchema,
  CommittedInputSchema,
  MarkerWrittenSchema,
  markerTimeout,
  OpenedBindingSchema,
} from "../protocol.ts";

const isResumed = OpenedBindingSchema.isAnyOf(["ResumedBinding"]);
const takeoverIntent = PendingChangeSchema.isAnyOf(["TakingOver"]);

const markerCustody = (commit: typeof CommittedBindingSchema.Type) =>
  CommittedBindingSchema.match(commit, {
    LiveCommit: ({ opened }) => ({
      previousOwner: isResumed(opened) ? opened.previousOwner : undefined,
      resumed: isResumed(opened),
      seal: opened.seal,
    }),
    RecoveredCommit: ({ change, seal }) => ({
      previousOwner: undefined,
      resumed: takeoverIntent(change),
      seal,
    }),
  });

export const markBindingLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* mark() {
      const bureau = yield* ReviewBureau;
      const hints = yield* SessionHints;
      const { clearMarker } = yield* DetachedBindingMarker;
      const routing = yield* SessionRouting;
      const markers = yield* BureauSessionMarkers;
      const { commit, session } = input;
      const { previousOwner, seal, resumed } = markerCustody(commit);

      if (resumed) {
        yield* bureau.markers.moveBinding(seal, previousOwner);

        if (previousOwner && previousOwner !== session) {
          yield* hints.dropSealHint(previousOwner, seal.id);
          yield* clearMarker(previousOwner, seal.id);
        }
      } else {
        yield* routing.hintSession(session, seal.id);
      }

      yield* hints.hintSeal(session, seal.id);

      return yield* markers.putMarker(session, seal).pipe(
        Effect.timeoutOption(markerTimeout),
        Effect.map(Option.isSome),
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `[directorate] could not set the seal marker of ${session}; the session's next Binding sets it again`,
            cause
          ).pipe(Effect.as(false))
        )
      );
    }),
  schemas: { input: CommittedInputSchema, output: MarkerWrittenSchema },
});
