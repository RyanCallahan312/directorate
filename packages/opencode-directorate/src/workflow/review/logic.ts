// The Review actor's effects: what each busy state of a live review runs (a new review's capture, a door job a caller
// left for it, rereading the store, filing past the deadline, settling runs missed across a reload, probing and waking a
// stalled Liaison, loading the Liaison's settings line), the desk they reach outside the machine's context, and the inner
// door those states open for their own seal.
import { SessionMessage } from "@opencode/schema/session-message";
import { createEffectLogic } from "@xstate/effect";
import {
  Context,
  DateTime,
  Effect,
  Fiber,
  Function,
  Option,
  Ref,
} from "effect";

import { Liaison } from "../../feature/agents/agent.ts";
import { settleChildren } from "../../feature/dispatch/dispatch.ts";
import {
  epilogue,
  LiaisonFiling,
  noticeId,
  UnattendedFiling,
} from "../../feature/report/report.ts";
import { describe } from "../../feature/settings/file.ts";
import { SettingsStore } from "../../feature/settings/settings.ts";
import { ignore, warnUnlessInterrupted } from "../../platform/error.ts";
import {
  readHostSessionActivity,
  Host,
  hostSessionIdleAt,
  isHostSessionOrphaned,
  isHostOutcomeSucceeded,
  isSynthetic,
  hostLocationKey,
  Mailroom,
  ProcessIdentity,
} from "../../platform/platform.ts";
import { currentEpochMillis } from "../../platform/stored.ts";
import type { EpochMillis } from "../../platform/stored.ts";
import {
  Records,
  ReportPublication,
  sameVersion,
} from "../../records/records.ts";
import type { Seal } from "../../seal/record.ts";
import type { SealId } from "../../seal/seal-id.ts";
import {
  RecoveryWake,
  ReviewDoor,
  SessionMarkers,
  SessionRouting,
} from "../../seal/seal.ts";
import { halted, recordWakeAdmitted, Recovery, waking } from "./custody.ts";
import { ReviewDesk } from "./desk.ts";
import { interruptedReview } from "./interrupted.ts";
import {
  FilingInputSchema,
  FreshInputSchema,
  IdInputSchema,
  RefreshInputSchema,
  RequestInputSchema,
  SealInputSchema,
  TransactedSchema,
} from "./protocol.ts";
import type { CommittedSchema, OutcomeSchema } from "./protocol.ts";
import { GRACE_MS } from "./window.ts";

export { ReviewDesk } from "./desk.ts";

export {
  AutoReportRequestSchema,
  CommittedSchema,
  FilingInputSchema,
  FilingRequestSchema,
  FreshInputSchema,
  IdInputSchema,
  LineAnswerSchema,
  OutcomeSchema,
  RefreshInputSchema,
  RefreshRequestSchema,
  ReportRequestSchema,
  RequestInputSchema,
  SealInputSchema,
  TransactedSchema,
} from "./protocol.ts";

export type {
  DoorJob,
  FilingRequest,
  RefreshRequest,
  Transacted,
} from "./protocol.ts";

/** How long a recovery wake may wait for the host to admit it; past that it is uncertain, and never sent again. */
export const WAKE_TIMEOUT = "20 seconds";

/**
 * How long a host read in the probe or the recovery wake may take. The wake runs uninterruptibly (its intent and outcome
 * are written in one region), so a read the host never answers would keep the review's writer alive through a reload
 * or shutdown: past this, the read is given up and the Liaison is not woken this time.
 */
export const HOST_READ_TIMEOUT = "10 seconds";

/** Why the deadline filing files a review the Liaison did not report. */
export const OVERDUE_REASON =
  "the Liaison did not report before lockdown; filed automatically";

type Committed = typeof CommittedSchema.Type;

/**
 * The door a Review actor's own busy state opens for its seal: while it runs filing, settling, or a wake, the existing
 * workflows it calls write this seal inline (admit, transition, commit) instead of asking the actor, which is busy
 * running them. `adopt` records each seal they commit with its store version, for the state to hand back.
 */
export const InnerDoor = Context.Reference<{
  readonly adopt: (committed: Committed) => Effect.Effect<void>;
  readonly holds: (sealId: SealId) => boolean;
}>("directorate/InnerDoor", {
  defaultValue: () => ({ adopt: () => Effect.void, holds: () => false }),
});

/**
 * What a busy state leaves the review as: the seal it committed and the store version that commit left, if any (read
 * from the store otherwise).
 */
export const adopted = Effect.fnUntraced(function* adopted(
  sealId: SealId,
  outcome: typeof OutcomeSchema.Type,
  committed?: Committed
) {
  const store = yield* Records;

  return TransactedSchema.make({
    at: yield* currentEpochMillis,
    outcome,
    seal: committed?.seal,
    // A version that cannot be read keeps the one the actor has: the next look at the store reads it again.
    version:
      committed?.version ??
      (yield* store
        .version(sealId)
        .pipe(Effect.orElseSucceed(Function.constUndefined))),
  });
});

/** Runs `body` behind the inner door for `sealId`; the seal it last committed, with its version, if any. */
const behindInnerDoor = <E, R>(
  sealId: SealId,
  body: Effect.Effect<void, E, R>
) =>
  Effect.gen(function* inner() {
    const latest = yield* Ref.make(Option.none<Committed>());

    yield* body.pipe(
      Effect.provideService(InnerDoor, {
        adopt: (committed) => Ref.set(latest, Option.some(committed)),
        holds: (id) => id === sealId,
      })
    );

    return Option.getOrUndefined(yield* Ref.get(latest));
  });

/**
 * `capturing`: the new review's capture its caller left under `requestId`: it commits the first seal and ledger and
 * hands them back. None left (the caller gave up first) captures nothing.
 */
export const captureLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* capture() {
      const desk = yield* ReviewDesk;
      const job = yield* desk.take(input.requestId);

      return Option.isSome(job)
        ? yield* job.value
        : TransactedSchema.make({
            at: yield* currentEpochMillis,
            outcome: "cancelled",
            seal: undefined,
            version: undefined,
          });
    }),
  schemas: { input: RequestInputSchema },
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

/**
 * `freshening`: whether the stored seal was written since the actor read it (a repair, another process), and the time
 * now on the Effect Clock, which the review checks its budget's phase against.
 */
export const freshLogic = createEffectLogic({
  effect: ({ input }) => {
    const held = input.version;

    const changed =
      held === undefined
        ? Effect.succeed(false)
        : Records.use((store) => store.version(input.id)).pipe(
            Effect.map((version) => !sameVersion(version, held)),
            Effect.orElseSucceed(() => false)
          );

    return Effect.all({ at: currentEpochMillis, changed });
  },
  schemas: { input: FreshInputSchema },
});

/** `restoring`: the seal as stored now, after an out-of-band change to it. */
export const restoreLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* restore() {
      const store = yield* Records;

      return yield* adopted(input.id, "unchanged", {
        seal: yield* store.load(input.id),
        version: undefined,
      });
    }),
  schemas: { input: IdInputSchema },
});

/**
 * `filing`: the review files its Directive: the Liaison's (`REPORT`: the protocol gates, the freshness check, drift, the
 * dossier), or an unattended one (`AUTO_REPORT`, or past the deadline and its grace period, which the filer checks again
 * itself). Everything up to the commit runs interruptibly, stopped by its caller's cancel; the commit, the publish of
 * `report.md` with the reported seal, and the answer run in one uninterruptible region. A gate that holds commits the
 * gaps it remembered and answers ProtocolHold. A failure is answered (or, for the deadline's own filing, logged) and
 * leaves the review open.
 */
export const fileLogic = createEffectLogic({
  effect: ({ input }) =>
    ReviewDesk.use((desk) => desk.file(input.id, input.filing)),
  schemas: { input: FilingInputSchema },
});

/**
 * `refreshing`: directorate_refresh re-pins the moved target and captures it again (three attempts against drift);
 * unchanged regions keep their marks, drift is cleared, and entries resting on what moved reopen. The capture runs
 * interruptibly, stopped by its caller's cancel before the commit; the commit of the new seal and ledger and the answer
 * run in one uninterruptible region.
 */
export const refreshLogic = createEffectLogic({
  effect: ({ input }) =>
    ReviewDesk.use((desk) => desk.refresh(input.id, input.refresh)),
  schemas: { input: RefreshInputSchema },
});

/**
 * `reconciling`: runs that ended while no plugin instance was listening. One server drives every review: a seal a
 * previous boot of it last wrote is this server's to settle.
 */
export const reconcileLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* reconcile() {
      const { seal } = input;

      const committed = seal
        ? yield* behindInnerDoor(
            input.id,
            settleChildren(seal).pipe(
              ignore(`could not recover review ${input.id}`, "Warn")
            )
          )
        : undefined;

      return yield* adopted(input.id, "unchanged", committed);
    }),
  schemas: { input: SealInputSchema },
});

/**
 * A standalone review whose Liaison ended a turn without reporting before this instance loaded: it may be woken. A review
 * the user stopped, or one a ship owns, is not this instance's to continue.
 */
export const recoverable = (seal: Seal, loadedAt: typeof EpochMillis.Type) =>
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
  const routing = yield* SessionRouting;

  const session = seal.ownerSession
    ? yield* routing.info(seal.ownerSession)
    : undefined;

  if (
    !session ||
    hostLocationKey(session.location) !== hostLocationKey(host.location) ||
    !Liaison.is(session.agent) ||
    session.time.archived ||
    session.revert
  ) {
    return;
  }

  const act = yield* readHostSessionActivity(host, session);

  const stalled =
    isHostSessionOrphaned(act) ||
    Option.exists(
      hostSessionIdleAt(act),
      (at) =>
        isHostOutcomeSucceeded(act.session.outcome) &&
        DateTime.toEpochMillis(at) >= DateTime.toEpochMillis(seal.createdAt)
    );

  return stalled ? session.id : undefined;
});

/**
 * `probing`: whether the review's Liaison is stalled here and still records this review: then `waking` may run.
 * Nothing is written.
 */
export const probeLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* probe() {
      const desk = yield* ReviewDesk;
      const markers = yield* SessionMarkers;
      const { seal } = input;

      if (!seal || !recoverable(seal, desk.loadedAt())) {
        return false;
      }

      const sessionID = yield* stalledOwner(seal);

      return (
        sessionID !== undefined &&
        (yield* markers.recordedMarker(sessionID)) === seal.id
      );
    }).pipe(
      // A host that does not answer leaves the Liaison unwoken this time; the next watch tick looks again.
      Effect.timeoutOption(HOST_READ_TIMEOUT),
      Effect.map(Option.getOrElse(() => false)),
      Effect.catchCause((cause) =>
        Effect.logWarning(
          `[directorate] could not recover review ${input.id}`,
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
  const door = yield* ReviewDoor;
  const desk = yield* ReviewDesk;
  const mailroom = yield* Mailroom;
  const { pid } = yield* ProcessIdentity;
  const loadedAt = desk.loadedAt();

  yield* door.mutate(sealId, RecoveryWake.make({}), (review) =>
    Effect.gen(function* resumeOwner() {
      const current = review.seal;

      if (
        !sessionID ||
        !recoverable(current, loadedAt) ||
        current.ownerSession !== sessionID ||
        Option.getOrUndefined(
          yield* stalledOwner(current).pipe(
            Effect.timeoutOption(HOST_READ_TIMEOUT)
          )
        ) !== sessionID
      ) {
        return { out: undefined };
      }

      const history = yield* host.session
        .context({ sessionID })
        .pipe(Effect.timeoutOption(HOST_READ_TIMEOUT));

      if (Option.isNone(history)) {
        return { out: undefined };
      }

      const messages = history.value;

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
      if (
        prior?.admitted &&
        (!delivered || prior.admittedAtOrAfter(loadedAt))
      ) {
        return { out: undefined };
      }

      // Uncertain: its intent was saved and its admission was not. The host's history may show it arrived; it is never
      // sent again either way.
      if (prior && !prior.admitted) {
        return delivered
          ? {
              out: undefined,
              seal: recordWakeAdmitted(
                current,
                pid,
                prior,
                yield* DateTime.now
              ),
            }
          : { out: undefined };
      }

      const recovery = Recovery.make({
        id: SessionMessage.ID.create(),
        ownerSession: sessionID,
      });

      // The intent is saved before the wake; past the bound, the wake stays uncertain and is not sent again. The send runs
      // on the activation's own fiber, so the bound stops the wait, never the host's admission.
      yield* review.checkpoint(waking(current, pid, recovery));

      const sent = yield* mailroom
        .detach(
          host.session.synthetic({
            delivery: "queue",
            id: recovery.id,
            sessionID,
            text: `Continue the existing Directorate review ${sealId} after OpenCode reloaded or restarted. Use its saved coverage, child runs and ledger, and finish with directorate_report. Do not start a new seal or extend the deadline.`,
          })
        )
        .pipe(
          Effect.flatMap(Fiber.join),
          Effect.timeoutOption(WAKE_TIMEOUT),
          Effect.map(Option.isSome),
          Effect.orElseSucceed(() => false)
        );

      return sent
        ? {
            out: undefined,
            seal: recordWakeAdmitted(
              current,
              pid,
              recovery,
              yield* DateTime.now
            ),
          }
        : { out: undefined };
    })
  );
});

/** `waking`: the recovery wake for the review's stalled Liaison, behind the inner door; a failure is logged. */
export const wakeLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* wake() {
      const committed = input.seal
        ? yield* behindInnerDoor(
            input.id,
            wakeOwner(input.id, input.seal.ownerSession).pipe(
              ignore(`could not recover review ${input.id}`, "Warn")
            )
          )
        : undefined;

      return yield* adopted(
        input.id,
        committed ? "revised" : "unchanged",
        committed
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
      hostLocationKey(parent.location) === hostLocationKey(host.location) &&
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
  warnUnlessInterrupted("could not deliver the recovered Directive")
);

/**
 * `closing`'s epilogue, once the filing is committed and its caller answered: the review's sessions close (running
 * children stop, and bindings and the seal marker go), then the notice the filing calls for: the
 * owner hears of an unattended filing, the caller of a recovered review hears the Liaison filed it. Then the note that
 * it is owed goes: a stop before that leaves it, and the next boot brings the review up to run it again. It runs again
 * after a reload too, which changes nothing already done: each notice has one host message id. A failure is logged;
 * nothing here reopens the seal.
 */
export const epilogueLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* finish() {
      const store = yield* ReportPublication;
      const { seal } = input;

      if (!seal) {
        return;
      }

      const md = yield* store.readReport(seal.id);

      yield* epilogue({ recovered: notifyRecoveredReview })(
        seal,
        md,
        seal.autoReported
          ? UnattendedFiling.make({
              reason: seal.directive?.reasons.at(-1) ?? "",
            })
          : LiaisonFiling.make({})
      );

      // Done, as far as it goes: a failure above was logged and is not tried again.
      yield* store.epilogueDone(seal.id);
    }).pipe(ignore(`could not finish the filing of ${input.id}`, "Warn")),
  schemas: { input: SealInputSchema },
});

/**
 * `settings.loading`: the Liaison's `[directorate settings]` line for the review's repository (none when the settings
 * set nothing), to freeze. A load that fails answers with what failed (`unreadable: …`), not to be frozen.
 */
export const settingsLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* settings() {
      if (!input.seal) {
        return { frozen: false, line: undefined };
      }

      const store = yield* SettingsStore;

      return yield* store.load(input.seal.repo).pipe(
        Effect.map((loaded) => ({
          frozen: true,
          line: describe(loaded.effective) || undefined,
        })),
        Effect.catch((error) =>
          Effect.succeed({
            frozen: false,
            line: `unreadable: ${error.message}`,
          })
        )
      );
    }),
  schemas: { input: SealInputSchema },
});
