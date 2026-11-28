// The Review actor's effects: what each busy state of a live review runs (a door job a caller left for it, rereading the
// store, filing past the deadline, settling runs missed across a reload, probing and waking a stalled Liaison), the desk
// they reach outside the machine's context, and the inner door those states open for their own seal.
import { SessionMessage } from "@opencode/schema/session-message";
import { createEffectLogic } from "@xstate/effect";
import {
  Clock,
  Context,
  DateTime,
  Effect,
  Fiber,
  Function,
  Option,
  Ref,
  Schema,
} from "effect";

import { Liaison } from "../../feature/agents/agent.ts";
import { settleChildren } from "../../feature/dispatch/dispatch.ts";
import {
  epilogue,
  LiaisonFiling,
  noticeId,
  UnattendedFiling,
} from "../../feature/report/report.ts";
import { ignore, recover } from "../../platform/error.ts";
import {
  activity,
  foreign,
  Host,
  idleAt,
  isOrphaned,
  isSucceeded,
  isSynthetic,
  locationKey,
  ProcessIdentity,
  RequestIdSchema,
} from "../../platform/platform.ts";
import type { RequestId } from "../../platform/platform.ts";
import { Records, sameVersion, StoreVersion } from "../../records/records.ts";
import { Seal } from "../../seal/record.ts";
import { SealIdSchema } from "../../seal/seal-id.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { RecoveryWake, Sessions } from "../../seal/seal.ts";
import { halted, Recovery, waking, woken } from "./custody.ts";
import { interruptedReview } from "./interrupted.ts";
import { GRACE_MS } from "./window.ts";

/** How long a recovery wake may wait for the host to admit it; past that it is uncertain, and never sent again. */
export const WAKE_TIMEOUT = "20 seconds";

/** Why the deadline filing files a review the Liaison did not report. */
export const OVERDUE_REASON =
  "the Liaison did not report before lockdown; filed automatically";

/** How a busy state ended for the machine: what it did, and what it leaves the review as. */
export const OutcomeSchema = Schema.Literals([
  "revised",
  "unchanged",
  "refused",
  "filed",
  "cancelled",
]);

/**
 * What a busy state hands the machine to adopt: the seal as committed (none if it read nothing), when it ended, the store
 * version it left, and whether the review's subagent calls are still open. Only what is on disk is ever handed back.
 */
export const TransactedSchema = Schema.Struct({
  at: Schema.Finite,
  lingers: Schema.Boolean,
  outcome: OutcomeSchema,
  seal: Schema.UndefinedOr(Seal),
  version: Schema.UndefinedOr(StoreVersion),
});

export type Transacted = typeof TransactedSchema.Type;

/** A door job a caller left for the actor: it runs the caller's transition, commits, and answers the caller itself. */
export type DoorJob = Effect.Effect<Transacted>;

/**
 * What a Review actor's effects reach outside its context: the door jobs callers left by request id (and the latch a
 * cancel trips in one), the answer to a CHECK, when this activation loaded, its unattended filer, the subagent calls
 * still open, and the memo entries freed when a review files.
 */
export class ReviewDesk extends Context.Service<
  ReviewDesk,
  {
    readonly answer: (requestId: RequestId) => Effect.Effect<void>;
    readonly cancel: (requestId: RequestId) => Effect.Effect<void>;
    readonly autoReport: (
      sealId: SealId,
      reason: string
    ) => Effect.Effect<void>;
    readonly filed: (sealId: SealId) => Effect.Effect<void>;
    readonly lingering: (sealId: SealId) => Effect.Effect<boolean>;
    readonly loadedAt: () => number;
    readonly take: (
      requestId: RequestId
    ) => Effect.Effect<Option.Option<DoorJob>>;
  }
>()("directorate/ReviewDesk") {}

/**
 * The door a Review actor's own busy state opens for its seal: while it runs filing, settling, or a wake, the existing
 * workflows it calls write this seal inline (admit, transition, commit) instead of asking the actor, which is busy
 * running them. `adopt` records each seal they commit, for the state to hand back.
 */
export const InnerDoor = Context.Reference<{
  readonly adopt: (seal: Seal) => Effect.Effect<void>;
  readonly holds: (sealId: SealId) => boolean;
}>("directorate/InnerDoor", {
  defaultValue: () => ({ adopt: () => Effect.void, holds: () => false }),
});

/** What a busy state leaves the review as, read after it ended: the seal it committed, or `fallback`. */
export const adopted = Effect.fnUntraced(function* adopted(
  sealId: SealId,
  outcome: typeof OutcomeSchema.Type,
  seal?: Seal
) {
  const store = yield* Records;
  const desk = yield* ReviewDesk;

  // A filed review's frozen values go with its `open` state.
  if (seal?.reportedAt) {
    yield* desk.filed(sealId);
  }

  return TransactedSchema.make({
    at: yield* Clock.currentTimeMillis,
    lingers: yield* desk.lingering(sealId),
    outcome,
    seal,
    // A version that cannot be read keeps the one the actor has: the next look at the store reads it again.
    version: yield* store
      .version(sealId)
      .pipe(Effect.orElseSucceed(Function.constUndefined)),
  });
});

/** Runs `body` behind the inner door for `sealId`; the seal it last committed, if any. */
const behindInnerDoor = <E, R>(
  sealId: SealId,
  body: Effect.Effect<void, E, R>
) =>
  Effect.gen(function* inner() {
    const latest = yield* Ref.make(Option.none<Seal>());

    yield* body.pipe(
      Effect.provideService(InnerDoor, {
        adopt: (seal) => Ref.set(latest, Option.some(seal)),
        holds: (id) => id === sealId,
      })
    );

    return Option.getOrUndefined(yield* Ref.get(latest));
  });

const SealInputSchema = Schema.Struct({ seal: Seal });

const IdInputSchema = Schema.Struct({ id: SealIdSchema });

const RequestInputSchema = Schema.Struct({
  id: SealIdSchema,
  requestId: RequestIdSchema,
});

/** `transacting`: the door job a caller left under `requestId`; none left (the caller gave up) is a cancelled one. */
export const transactLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* transact() {
      const desk = yield* ReviewDesk;
      const job = yield* desk.take(input.requestId);

      return Option.isSome(job)
        ? yield* job.value
        : yield* adopted(input.id, "cancelled");
    }),
  schemas: { input: RequestInputSchema },
});

/** `freshening`: whether the stored seal was written since the actor read it (a repair, another process). */
export const freshLogic = createEffectLogic({
  effect: ({ input }) =>
    Records.use((store) => store.version(input.id)).pipe(
      Effect.map((version) => !sameVersion(version, input.version)),
      Effect.orElseSucceed(() => false)
    ),
  schemas: {
    input: Schema.Struct({
      id: SealIdSchema,
      version: StoreVersion,
    }),
  },
});

/** `restoring`: the seal as stored now, after an out-of-band change to it. */
export const restoreLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* restore() {
      const store = yield* Records;

      return yield* adopted(input.id, "unchanged", yield* store.load(input.id));
    }),
  schemas: { input: IdInputSchema },
});

/**
 * `filing`: past the deadline and its grace period, the unattended Directive. The filer re-checks the time itself under
 * the door; a failure is logged and leaves the review open.
 */
export const fileLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* file() {
      const desk = yield* ReviewDesk;

      const seal = yield* behindInnerDoor(
        input.id,
        desk
          .autoReport(input.id, OVERDUE_REASON)
          .pipe(
            ignore(`could not save the deadline report for ${input.id}`, "Warn")
          )
      );

      return yield* adopted(input.id, seal ? "filed" : "unchanged", seal);
    }),
  schemas: { input: IdInputSchema },
});

/** `reconciling`: runs that ended while no plugin instance was listening; another live server's review is left alone. */
export const reconcileLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* reconcile() {
      const seal = yield* behindInnerDoor(
        input.seal.id,
        Effect.gen(function* settle() {
          if (!(yield* foreign(input.seal.pid))) {
            yield* settleChildren(input.seal);
          }
        }).pipe(ignore(`could not recover review ${input.seal.id}`, "Warn"))
      );

      return yield* adopted(input.seal.id, "unchanged", seal);
    }),
  schemas: { input: SealInputSchema },
});

/**
 * A standalone review whose Liaison ended a turn without reporting before this instance loaded: it may be woken. A review
 * the user stopped, or one a ship owns, is not this instance's to continue.
 */
export const recoverable = (seal: Seal, loadedAt: number) =>
  Liaison.is(seal.owner) &&
  !seal.reportedAt &&
  !seal.halted &&
  seal.ship === undefined &&
  DateTime.toEpochMillis(seal.createdAt) < loadedAt;

/**
 * The Liaison's session, if it is here and stalled: left mid-turn by a restart, or idle after a turn of this review that
 * succeeded without reporting.
 */
const stalledOwner = Effect.fnUntraced(function* stalledOwner(seal: Seal) {
  const host = yield* Host;
  const sessions = yield* Sessions;

  const session = seal.ownerSession
    ? yield* sessions.info(seal.ownerSession)
    : undefined;

  if (
    !session ||
    locationKey(session.location) !== locationKey(host.location) ||
    !Liaison.is(session.agent) ||
    session.time.archived ||
    session.revert
  ) {
    return;
  }

  const act = yield* activity(host, session);

  const stalled =
    isOrphaned(act.state) ||
    Option.exists(
      idleAt(act),
      (at) =>
        isSucceeded(act.session.outcome) &&
        at >= DateTime.toEpochMillis(seal.createdAt)
    );

  return stalled ? session.id : undefined;
});

/**
 * `probing`: whether the review's Liaison is stalled here, still records this review, and no other live server drives
 * it: then `waking` may run. Nothing is written.
 */
export const probeLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* probe() {
      const desk = yield* ReviewDesk;
      const sessions = yield* Sessions;
      const { seal } = input;

      if (!recoverable(seal, desk.loadedAt()) || (yield* foreign(seal.pid))) {
        return false;
      }

      const sessionID = yield* stalledOwner(seal);

      return (
        sessionID !== undefined &&
        (yield* sessions.recordedSeal(sessionID)) === seal.id
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          `[directorate] could not recover review ${input.seal.id}`,
          cause
        ).pipe(Effect.as(false))
      )
    ),
  schemas: { input: SealInputSchema },
});

/**
 * The recovery wake, under the door as a RecoveryWake (uninterruptible once loaded). It checks again that the Liaison is
 * stalled here and the review is not interrupted (an interrupted one is halted instead). A wake whose intent was saved
 * but whose admission was not is uncertain: it is never sent again (an acknowledgement the host's history shows is
 * recorded); progress then comes from an explicit resume or the deadline filing. Otherwise the intent is saved, the wake
 * is sent with a bound on how long the host may take to admit it, and its admission is saved; past the bound the intent
 * stays, uncertain.
 */
const wakeOwner = Effect.fnUntraced(function* wakeOwner(
  sealId: SealId,
  sessionID: Seal["ownerSession"]
) {
  const host = yield* Host;
  const sessions = yield* Sessions;
  const desk = yield* ReviewDesk;
  const { pid } = yield* ProcessIdentity;
  const loadedAt = desk.loadedAt();

  yield* sessions.mutate(sealId, RecoveryWake.make({}), (review) =>
    Effect.gen(function* resumeOwner() {
      const current = review.seal;

      if (
        !sessionID ||
        !recoverable(current, loadedAt) ||
        current.ownerSession !== sessionID ||
        (yield* foreign(current.pid)) ||
        (yield* stalledOwner(current)) !== sessionID
      ) {
        return { out: undefined };
      }

      const messages = yield* host.session.context({ sessionID });

      if (interruptedReview(current, messages)) {
        return { out: undefined, seal: halted(current) };
      }

      const prior =
        current.recovery?.ownerSession === sessionID
          ? current.recovery
          : undefined;

      const delivered =
        prior !== undefined &&
        messages.some(
          (message) => isSynthetic(message) && message.id === prior.id
        );

      // A still-queued wake does not need a duplicate, nor does one already handled by this instance.
      if (prior?.admitted && (!delivered || prior.admittedMillis >= loadedAt)) {
        return { out: undefined };
      }

      // Uncertain: its intent was saved and its admission was not. The host's history may show it arrived; it is never
      // sent again either way.
      if (prior && !prior.admitted) {
        return delivered
          ? {
              out: undefined,
              seal: woken(current, pid, prior, yield* DateTime.now),
            }
          : { out: undefined };
      }

      const recovery = Recovery.make({
        id: SessionMessage.ID.create(),
        ownerSession: sessionID,
      });

      // The intent is saved before the wake; past the bound, the wake stays uncertain and is not sent again.
      yield* review.checkpoint(waking(current, pid, recovery));

      const sent = yield* host.session
        .synthetic({
          delivery: "queue",
          id: recovery.id,
          sessionID,
          text: `Continue the existing Directorate review ${sealId} after OpenCode reloaded or restarted. Use its saved coverage, child runs and ledger, and finish with directorate_report. Do not start a new seal or extend the deadline.`,
        })
        .pipe(
          Effect.forkDetach,
          Effect.flatMap(Fiber.join),
          Effect.timeoutOption(WAKE_TIMEOUT),
          Effect.map(Option.isSome),
          Effect.orElseSucceed(() => false)
        );

      return sent
        ? {
            out: undefined,
            seal: woken(current, pid, recovery, yield* DateTime.now),
          }
        : { out: undefined };
    })
  );
});

/** `waking`: the recovery wake for the review's stalled Liaison, behind the inner door; a failure is logged. */
export const wakeLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* wake() {
      const seal = yield* behindInnerDoor(
        input.seal.id,
        wakeOwner(input.seal.id, input.seal.ownerSession).pipe(
          ignore(`could not recover review ${input.seal.id}`, "Warn")
        )
      );

      return yield* adopted(
        input.seal.id,
        seal ? "revised" : "unchanged",
        seal
      );
    }),
  schemas: { input: SealInputSchema },
});

/** Whether the review is past its deadline and the grace period the Liaison has to report itself, at `at`. */
export const overdueAt = (seal: Seal, at: number) =>
  at >= DateTime.toEpochMillis(seal.deadline) + GRACE_MS;

/** Tells the caller of a review its actor woke that its Liaison filed the Directive, if the caller is still here. */
export const notifyRecoveredReview = Effect.fnUntraced(
  function* notifyRecoveredReview(seal: Seal, md: string) {
    const host = yield* Host;

    if (!seal.ownerSession) {
      return;
    }

    const { parentID } = yield* host.session.get({
      sessionID: seal.ownerSession,
    });

    if (!parentID) {
      return;
    }

    const parent = yield* host.session.get({ sessionID: parentID });

    if (
      locationKey(parent.location) === locationKey(host.location) &&
      !parent.time.archived &&
      !parent.revert
    ) {
      // Once: the host admits the notice's id once, however often the closing epilogue runs.
      yield* host.session.synthetic({
        id: yield* noticeId(seal, "recovered"),
        resume: false,
        sessionID: parentID,
        text: `The Directorate finished the recovered review ${seal.id}:\n\n${md}`,
      });
    }
  },
  recover("could not deliver the recovered Directive")
);

/**
 * `closing`'s epilogue, once the filing is committed and its caller answered: the review's sessions close (running
 * children stop, bindings and the seal marker go, memo entries are freed), then the notice the filing calls for: the
 * owner hears of an unattended filing, the caller of a recovered review hears the Liaison filed it. It runs again after
 * a reload, which changes nothing already done: each notice has one host message id. A failure is logged; nothing here
 * reopens the seal.
 */
export const epilogueLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* finish() {
      const store = yield* Records;
      const { seal } = input;
      const md = yield* store.readReport(seal.id);

      yield* epilogue({
        filed: Function.constVoid,
        recovered: notifyRecoveredReview,
      })(
        seal,
        md,
        seal.autoReported
          ? UnattendedFiling.make({
              reason: seal.directive?.reasons.at(-1) ?? "",
            })
          : LiaisonFiling.make({})
      );
    }).pipe(ignore(`could not finish the filing of ${input.seal.id}`, "Warn")),
  schemas: { input: SealInputSchema },
});
