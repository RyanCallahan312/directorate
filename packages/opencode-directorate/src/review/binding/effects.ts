import { createEffectLogic } from "@xstate/effect";
import {
  Struct,
  Context,
  Deferred,
  Effect,
  Exit,
  MutableHashMap,
  Option,
  Schema,
} from "effect";

import { ignore } from "#platform/error.ts";
import { Host, SessionHints } from "#platform/platform.ts";
import type { Channel, RequestId } from "#platform/platform.ts";
import { RecordDiscovery, Records, sealIdOf } from "#records/records.ts";
import type { registerReport } from "#report/report.ts";
import {
  ClearInputSchema,
  ClearedPrefixSchema,
  BindingWorkSchema,
  CommittedInputSchema,
  markerTimeout,
  OpenedBindingSchema,
  OpenInputSchema,
  RetireInputSchema,
  StartInputSchema,
  ValidatedBindingSchema,
} from "#review/binding/protocol.ts";
import type { SealInput } from "#review/binding/protocol.ts";
import { recheckSummary, sealSummary } from "#review/binding/summary.ts";
import { ReviewCapture } from "#review/capture.ts";
import { AbandonRefused } from "#review/custody.ts";
import { prepareFreshCapture } from "#review/lifecycle/capture.ts";
import {
  prepareRecheckCapture,
  recheckable,
  ReviewConflict,
} from "#review/lifecycle/recheck.ts";
import {
  REVIEW_SCOPE_TARGET,
  InvalidRequest,
  isReviewScope,
} from "#review/request.ts";
import { SessionMarkers } from "#review/session-ports.ts";
import type { Seal } from "#seal/record.ts";
import { DistillLines, SessionRouting, withBudgetFooter } from "#seal/seal.ts";
import { Target } from "#seal/target.ts";
import type { Profile } from "#settings/file.ts";
import { resolve, selectProfile } from "#settings/file.ts";
import { SettingsStore } from "#settings/settings.ts";

export type Abandon = Effect.Success<
  ReturnType<typeof registerReport>
>["abandon"];

export class BindingReplies extends Context.Service<
  BindingReplies,
  Channel<string, Error>
>()("directorate/BindingReplies") {}

export class RetireReplacedReview extends Context.Service<
  RetireReplacedReview,
  Abandon
>()("directorate/RetireReplacedReview") {}

const answerStart = (requestId: RequestId, exit: Exit.Exit<string, Error>) =>
  BindingReplies.use((starts) => starts.reply(requestId, exit)).pipe(
    Effect.asVoid
  );

const answering = <A, E extends Error, R>(
  requestId: RequestId,
  step: Effect.Effect<A, E, R>
) =>
  step.pipe(
    Effect.tapError((failure) => answerStart(requestId, Exit.fail(failure)))
  );

class StartCancelled extends Schema.TaggedError<
  StartCancelled,
  { readonly brand: unique symbol }
>()("StartCancelled", { message: Schema.String }) {}

const makeBindingCancellationLatches = () => {
  const cancellationLatches = MutableHashMap.empty<
    RequestId,
    Deferred.Deferred<true>
  >();

  const latch = (requestId: RequestId) => {
    const existingLatch = Option.getOrUndefined(
      MutableHashMap.get(cancellationLatches, requestId)
    );

    if (existingLatch) {
      return existingLatch;
    }

    const firstUseLatch = Deferred.makeUnsafe<true>();
    MutableHashMap.set(cancellationLatches, requestId, firstUseLatch);

    return firstUseLatch;
  };

  return {
    checkCancelled: (requestId: RequestId) =>
      Deferred.isDone(latch(requestId)).pipe(
        Effect.flatMap((cancelled) =>
          cancelled
            ? Effect.fail(
                new StartCancelled({
                  message:
                    "The review was not started: its caller cancelled it before it committed.",
                })
              )
            : Effect.void
        )
      ),
    latch,
    release: (requestId: RequestId) =>
      Effect.sync(() => {
        MutableHashMap.remove(cancellationLatches, requestId);
      }),
    trip: (requestId: RequestId) =>
      Deferred.succeed(latch(requestId), true).pipe(Effect.asVoid),
  };
};

export class BindingCancellationLatches extends Context.Service<
  BindingCancellationLatches,
  ReturnType<typeof makeBindingCancellationLatches>
>()("directorate/BindingCancellationLatches") {}

export const activationLatches = Effect.sync(makeBindingCancellationLatches);

export const validateLogic = createEffectLogic({
  effect: ({ input }) =>
    answering(
      input.requestId,
      Effect.gen(function* validate() {
        const store = yield* Records;
        const routing = yield* SessionRouting;
        const { actor, request } = input.start;

        const earlier =
          request.recheck !== undefined && request.recheck !== ""
            ? yield* store.load(yield* sealIdOf(request.recheck, "lookup"))
            : undefined;

        if (earlier) {
          yield* recheckable(earlier);
        }

        const replaced = yield* routing.active(actor.session);

        if (replaced) {
          if (!(request.abandon === true)) {
            return yield* new ReviewConflict({
              message: `This session already holds an active containment seal ${replaced.id}. Close it with directorate_report, or pass abandon: true to file its partial directive and start over.`,
            });
          }

          if (replaced.ownerSession !== actor.session) {
            return yield* new AbandonRefused({ seal: replaced.id });
          }
        }

        yield* (yield* BindingCancellationLatches).checkCancelled(
          input.requestId
        );

        const { cases } = ValidatedBindingSchema;

        if (earlier) {
          return cases.RecheckBinding.make({ earlier, prior: replaced });
        }

        return cases.FreshBinding.make({ prior: replaced });
      })
    ),
  schemas: { input: StartInputSchema, output: ValidatedBindingSchema },
});

type OpenInput = typeof OpenInputSchema.Type;

/** The requester's focus, read once: the seal records it as `question`, and Stage 0 folds it into the brief. */
const focusOf = (input: OpenInput) => {
  const question = input.start.request.question?.trim();

  return question === "" ? undefined : question;
};

type CaptureLatch = ReturnType<BindingCancellationLatches["Service"]["latch"]>;

const captureRecheck = Effect.fnUntraced(function* captureRecheck(
  input: OpenInput,
  earlier: Seal,
  latch: CaptureLatch
) {
  const { actor: a, request } = input.start;
  const capture = yield* ReviewCapture;
  const store = yield* Records;
  const focus = focusOf(input);

  const { attempt, id } = yield* prepareRecheckCapture({
    budgetMinutes: request.budget_minutes,
    intent: {
      carried: earlier.brief,
      // Why: a re-check keeps the earlier review's mode, which already set its bar.
      explicitBar: true,
      focus,
      plan: request.plan,
      stated: request.intent,
    },
    ledger: yield* store.loadLedger(earlier.id),
    owner: a,
    prior: earlier,
    question: focus,
    target: request.target,
  });

  const r = yield* capture.capture(id, attempt, latch);

  return OpenedBindingSchema.make({
    seal: r.seal,
    text: recheckSummary(earlier, r),
  });
});

const presetTarget = Effect.fnUntraced(function* presetTarget(
  request: SealInput,
  settings: Profile
) {
  if (request.target) {
    return Target.make(request.target);
  }

  const name = request.scope ?? settings.default_scope;

  if (isReviewScope(name)) {
    return Target.make(REVIEW_SCOPE_TARGET[name]);
  }

  const { scopes } = settings;
  const named = Object.hasOwn(scopes, name) ? scopes[name] : undefined;

  if (!named) {
    return yield* new InvalidRequest({
      message: `Unknown review scope "${name}". Check directorate.jsonc.`,
    });
  }

  const { scope, ...filters } = named;

  return Target.make({ ...REVIEW_SCOPE_TARGET[scope], ...filters });
});

const requestedTarget = Effect.fnUntraced(function* requestedTarget(
  request: SealInput,
  settings: Profile
) {
  const target = yield* presetTarget(request, settings);

  if (
    request.includeUntracked !== undefined &&
    request.target?.includeUntracked !== undefined
  ) {
    return yield* new InvalidRequest({
      message: "Pass includeUntracked only once.",
    });
  }

  const selection = Target.make(
    Struct.assign(target, {
      paths: request.paths,
      exclude: request.exclude,
      includeUntracked: request.includeUntracked ?? target.includeUntracked,
    })
  );

  return yield* Effect.fromResult(selection.within(target)).pipe(
    Effect.mapError((message) => new InvalidRequest({ message }))
  );
});

const captureFresh = Effect.fnUntraced(function* captureFresh(
  input: OpenInput,
  latch: CaptureLatch
) {
  const { actor: a, request } = input.start;
  const host = yield* Host;
  const capture = yield* ReviewCapture;
  const routing = yield* SessionRouting;
  const settings = yield* SettingsStore;
  const desk = yield* BindingCancellationLatches;

  const requested =
    request.repo !== undefined && request.repo !== ""
      ? request.repo
      : yield* routing.directory(a.session);

  const repo =
    requested !== undefined && requested !== ""
      ? requested
      : host.location.directory;

  yield* RecordDiscovery.use((discovery) => discovery.gc()).pipe(
    ignore("old seal cleanup failed", "Warn")
  );
  yield* desk.checkCancelled(input.requestId);
  const configured = (yield* settings.load(repo)).effective;

  const name = request.profile ?? request.mode;
  const profile = selectProfile(configured, name);

  if (!profile) {
    return yield* new InvalidRequest({
      message: `Unknown review profile "${name}". Check directorate.jsonc.`,
    });
  }

  const { panel, budgetMinutes, lensesOff } = resolve(profile, {
    budgetMinutes: request.budget_minutes,
    panel: request.panel,
    panelModels: request.panel_models,
  });

  const focus = focusOf(input);

  const { attempt, id } = yield* prepareFreshCapture({
    budgetMinutes,
    intent: {
      explicitBar: name !== undefined,
      focus,
      plan: request.plan,
      stated: request.intent,
    },
    lensesOff,
    owner: a,
    profile,
    panel,
    question: focus,
    repo,
    target: yield* requestedTarget(request, profile),
  });

  const seal = yield* capture.capture(id, attempt, latch);
  const distillLines = yield* DistillLines;

  return OpenedBindingSchema.make({
    seal,
    text: sealSummary(seal, distillLines),
  });
});

const opening = Effect.fnUntraced(function* opening(input: OpenInput) {
  const desk = yield* BindingCancellationLatches;
  yield* desk.checkCancelled(input.requestId);
  const latch = desk.latch(input.requestId);

  return yield* ValidatedBindingSchema.match(input.plan, {
    FreshBinding: () => captureFresh(input, latch),
    RecheckBinding: ({ earlier }) => captureRecheck(input, earlier, latch),
  });
});

export const openLogic = createEffectLogic({
  effect: ({ input }) =>
    answering(input.requestId, opening(input)).pipe(
      Effect.map((opened) =>
        BindingWorkSchema.cases.Committed.make({
          opened,
          prior: input.plan.prior,
          requestId: input.requestId,
        })
      )
    ),
  schemas: {
    input: OpenInputSchema,
    output: BindingWorkSchema.cases.Committed,
  },
});

export const retireLogic = createEffectLogic({
  effect: ({ input }) =>
    answering(
      input.requestId,
      Effect.gen(function* retire() {
        if (input.prior) {
          const abandon = yield* RetireReplacedReview;

          yield* abandon(input.prior.id, input.session);
        }
      })
    ),
  schemas: { input: RetireInputSchema, output: Schema.Void },
});

export const markBindingLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* mark() {
      const hints = yield* SessionHints;
      const routing = yield* SessionRouting;
      const markers = yield* SessionMarkers;

      const {
        session,
        opened: { seal },
      } = input;

      yield* routing.hintSession(session, seal.id);
      yield* hints.hintSeal(session, seal.id);
      yield* markers
        .putMarker(session, seal)
        .pipe(
          Effect.timeoutOption(markerTimeout),
          ignore(`could not set the seal marker of ${session}`, "Warn")
        );
    }).pipe(Effect.uninterruptible),
  schemas: { input: CommittedInputSchema, output: Schema.Void },
});

export const finishLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* finish() {
      const { seal, text } = input.opened;
      const { content } = yield* withBudgetFooter(seal, text);
      yield* answerStart(input.requestId, Exit.succeed(content));
    }),
  schemas: { input: CommittedInputSchema, output: Schema.Void },
});

export const clearLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* clear() {
      const markers = yield* SessionMarkers;
      const hints = yield* SessionHints;

      yield* Effect.forEach(
        input.clears,
        (seal) =>
          hints
            .dropSealHint(input.session, seal)
            .pipe(
              Effect.andThen(
                markers
                  .removeMarkerIf(input.session, seal)
                  .pipe(Effect.timeoutOption(markerTimeout))
              )
            ),
        { concurrency: 1, discard: true }
      );

      return input.clears.length;
    }).pipe(Effect.uninterruptible),
  schemas: { input: ClearInputSchema, output: ClearedPrefixSchema },
});
