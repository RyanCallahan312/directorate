import { createEffectLogic } from "@xstate/effect";
import { Effect, FileSystem, Option, Path } from "effect";

import { ignore } from "../../../../platform/error.ts";
import type { SessionId } from "../../../../platform/host-id.ts";
import { SessionHints } from "../../../../platform/platform.ts";
import { Records } from "../../../../records/records.ts";
import type { SealId } from "../../../../seal/seal-id.ts";
import { SessionMarkers } from "../../../../seal/seal.ts";
import {
  decideIntentRecovery,
  IntentRecoverySchema,
  bindingIntents,
} from "../intent.ts";
import {
  BindingRecoveredSchema,
  BindingInputSchema,
  markerTimeout,
} from "../protocol.ts";

const rehint = Effect.fnUntraced(function* rehint(session: SessionId) {
  const hints = yield* SessionHints;
  const markers = yield* SessionMarkers;
  const store = yield* Records;

  const markerWithinTimeout = yield* markers
    .recordedMarker(session)
    .pipe(
      Effect.timeoutOption(markerTimeout),
      Effect.map(Option.flatMap(Option.fromNullishOr))
    );

  const found = (id: SealId) =>
    store
      .find(id)
      .pipe(
        Effect.map(Option.fromNullishOr),
        Effect.orElseSucceed(Option.none)
      );

  const named = Option.isSome(markerWithinTimeout)
    ? yield* found(markerWithinTimeout.value)
    : Option.none();

  const hinted = Option.fromNullishOr(yield* hints.sealHint(session));

  const reported = Option.isSome(hinted)
    ? yield* found(hinted.value)
    : Option.none();

  if (
    Option.isSome(hinted) &&
    Option.exists(reported, (seal) => seal.reportedAt !== undefined)
  ) {
    yield* hints.dropSealHint(session, hinted.value);
  }

  const stale = named.pipe(
    Option.filter((seal) => seal.reportedAt !== undefined)
  );

  if (Option.isSome(stale)) {
    return Option.some(stale.value.id);
  }

  for (const seal of Option.toArray(named)) {
    if (seal.ownerSession === session) {
      yield* hints.hintSeal(session, seal.id);
    }
  }

  return Option.none<SealId>();
});

const removeUncommittedCapture = Effect.fnUntraced(
  function* removeUncommittedCapture(proposed: SealId) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const { root } = yield* Records;
    const dir = paths.join(root, proposed);

    if (!(yield* fs.exists(paths.join(dir, "commit.json")))) {
      yield* fs
        .remove(dir, { force: true, recursive: true })
        .pipe(ignore(`could not remove the abandoned capture ${dir}`));
    }
  }
);

export const recoverLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* recover() {
      const store = yield* Records;
      const pending = yield* bindingIntents;
      const intent = Option.getOrUndefined(yield* pending.load(input.session));

      const { cases } = BindingRecoveredSchema;

      if (!intent) {
        const stale = yield* rehint(input.session).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `[directorate] could not rebuild the session hint of ${input.session}`,
              cause
            ).pipe(Effect.as(Option.none<SealId>()))
          )
        );

        return Option.match(stale, {
          onNone: () => cases.NoPendingBinding.make({}),
          onSome: (sealId) => cases.ClearReportedMarker.make({ sealId }),
        });
      }

      const proposed = yield* store.find(intent.proposed);

      const prior = intent.priorSeal
        ? yield* store.find(intent.priorSeal)
        : undefined;

      return yield* IntentRecoverySchema.match(
        decideIntentRecovery(intent, {
          prior,
          proposed,
          session: input.session,
        }),
        {
          DiscardLostTakeover: () =>
            pending
              .clear(input.session)
              .pipe(Effect.as(cases.NoPendingBinding.make({}))),
          KeepPriorCustodyConflict: () =>
            Effect.succeed(cases.RetainedIntentConflict.make({})),
          RemoveUncommittedProposal: ({ proposed: id }) =>
            removeUncommittedCapture(id).pipe(
              Effect.andThen(pending.clear(input.session)),
              Effect.as(cases.NoPendingBinding.make({}))
            ),
          ResumeCommittedBinding: ({ change, prior: retired, seal }) =>
            Effect.succeed(
              cases.RecoveredCommit.make({ change, prior: retired, seal })
            ),
        }
      );
    }),
  schemas: { input: BindingInputSchema, output: BindingRecoveredSchema },
});
