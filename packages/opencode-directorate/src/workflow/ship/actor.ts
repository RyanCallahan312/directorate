// The live Ship actor: one per ship session (`ship:<sessionID>`), fronted by the activation's Ship Office. Every event
// that starts a job (a command, a host event, the idle hook, a new seal, the session's deletion) is admitted in any
// state into the actor's inbox, which `progress` takes up in order once it rests; the deletion first. Its `live` state
// runs three orthogonal regions. `progress` serves one job at a time (a queued job, a reconciliation, a render's
// verdict, the repair of an attach a stop cut short): it reads the stored ship, gathers the host's evidence in named
// states, and adopts only what its effects wrote; a state that only reads gives way to a pending deletion. `context`
// answers the model-request hook (`renderPlan`) whenever it is asked, even while `progress` is submitting, so a host
// that assembles a request from inside an admission never waits on the admission; it writes nothing but a plan's
// render, and leaves any other finding to `progress`. `watch` re-arms its timer and marks a running ship due for
// reconciliation, making up for callbacks the host never sent; the Station's gap in the event stream does too, in any
// state.
import { setupEffect } from "@xstate/effect";
import { Effect, Exit, Option, Predicate, Result, Schema } from "effect";

import { MessageIdSchema, SessionIdSchema } from "../../platform/host-id.ts";
import { RequestIdSchema } from "../../platform/platform.ts";
import type { RequestId } from "../../platform/platform.ts";
import { parseRequest } from "../review/request.ts";
import {
  cancelFirst,
  clears,
  describe,
  fromAgent,
  isForget,
  isPause,
  isRecheck,
  isResume,
  isStart,
  isStatus,
  restartAttached,
  ShipCommandRefused,
  ShipElsewhere,
  ShipStatus,
} from "./command.ts";
import type { ShipCommand } from "./command.ts";
import {
  BLOCKED,
  compacted,
  handoff,
  isBusy,
  noProvenance,
} from "./evidence.ts";
import {
  cancelled,
  drove,
  EntrySchema,
  InboxKindSchema,
  isTraced,
  isUnproven,
  isUntraced,
  isUserKind,
  isConfirmation,
  isRelocation,
  isWait,
  noticeSettled,
  reconciliation,
  relinked,
  relocated,
  requestFor,
  SettledSchema,
  unclassified,
  unconfirmed,
  yieldsTo,
} from "./handoff.ts";
import type { Proof, Settled } from "./handoff.ts";
import {
  AdvanceMode,
  attached,
  attribution,
  blocked,
  checkpointed,
  classified,
  CommandTrigger,
  committed,
  confirmed,
  decided,
  DecisionSchema,
  DeletedTrigger,
  dropped,
  EnqueuedTrigger,
  IdleTrigger,
  inquired,
  isDeletedTrigger,
  isHookJob,
  JobSchema,
  linked,
  load,
  MovedTrigger,
  probed,
  promoted,
  ReconcileTrigger,
  recovery,
  RefusalSchema,
  RenderedTrigger,
  renderCommitted,
  repaired,
  replanned,
  SealedTrigger,
  SettledTrigger,
  ShipDesk,
  StartMode,
  submitted,
  TerminalTrigger,
  TriggerFields,
  TriggerSchema,
  UnplanVerdict,
  UnqueueVerdict,
  PauseVerdict,
  VerdictSchema,
} from "./logic.ts";
import type { Verdict } from "./logic.ts";
import {
  admitted,
  attached as joined,
  awaited,
  claimed,
  consumed,
  delivered,
  hostFailed,
  isActive,
  isComplete,
  isFinishStep,
  isPaused,
  isReviewStep,
  isRunning,
  isWaiting,
  noticeQueued,
  paused,
  PlanSchema,
  queued,
  rechecks,
  resumed,
  settled,
  ShipState,
  traced,
  unplanned,
  unqueued,
} from "./state.ts";

const Ship = Schema.toType(ShipState);
const MessageID = Schema.toType(MessageIdSchema);
const SessionID = Schema.toType(SessionIdSchema);

/** How often a running ship reconciles unasked, for the callbacks it may have missed. */
export const WATCH_MS = 30_000;

const RunSchema = Schema.Struct({
  boot: Schema.String,
  location: Schema.String,
  pid: Schema.Finite,
});

/** One model request the `context` region answers: its request id, and its messages as the render reads them. */
const RenderRequestSchema = Schema.Struct({
  entries: Schema.Array(EntrySchema),
  requestId: RequestIdSchema,
});

const Requested = { requestId: RequestIdSchema };

const AtFields = {
  at: Schema.Finite,
  failed: Schema.optional(Schema.String),
};

const ContextSchema = Schema.Struct({
  accepted: Schema.optional(RequestIdSchema),
  /**
   * An attach is left undecided (a stop cut it short, or its review did not answer and its record names no ship yet):
   * the `watch` keeps reconciling, so its repair asks the review again, until the review's answer decides it.
   */
  attachPending: Schema.Boolean,
  /** The last request a caller cancelled: its job still finishes (a commit is never abandoned), and nobody hears it. */
  cancelled: Schema.optional(RequestIdSchema),
  /**
   * What is due once `progress` rests: `reconcile`, a reconciliation from the host's record, set by the `watch` timer, by
   * the Station's gap (in any state, coalesced while a job runs), and on restore for a running ship a prior boot drove.
   */
  due: Schema.Struct({ reconcile: Schema.Boolean }),
  /** The command's session runs a Directorate agent, which may not drive a ship. */
  fromAgent: Schema.Boolean,
  /**
   * The jobs commands and host events asked for, oldest first, each admitted the moment it arrives, in any state, and
   * taken up in order once `progress` rests: nothing a busy ship hears is lost or left to its sender to retry. A
   * session's deletion goes first, and a job still reading gives way to it.
   */
  inbox: Schema.Array(JobSchema),
  job: Schema.optional(JobSchema),
  /** What each queued input is, by inbox ID, until it settles. A rehydrated actor forgets them. */
  kinds: Schema.Record(MessageID, InboxKindSchema),
  /** When the job's ship was read. */
  now: Schema.Finite,
  /** This location's ship: events act on it. */
  owned: Schema.Boolean,
  /** Model requests waiting for the `context` region. */
  renders: Schema.Array(RenderRequestSchema),
  /**
   * The jobs renders left `progress`, oldest first: what a render found its plan needs besides the render, written once
   * `progress` rests, which then answers the render. The `context` region writes nothing but a plan's render, so no
   * job's write ever overwrites, or is overwritten by, one of its own.
   */
  rulings: Schema.Array(JobSchema),
  run: RunSchema,
  /** `progress` is submitting: a render may only record the plan's render, never change the ship otherwise. */
  sending: Schema.Boolean,
  sessionID: SessionID,
  /** The ship as last stored, wherever it runs. */
  ship: Schema.optional(Ship),
  /** The number of the last write adopted: an older one never replaces it. */
  version: Schema.Finite,
  /**
   * The ship is being stopped (a handover, an eviction, a drain): the job in hand finishes, then the ship stops at rest
   * without taking up another; what its inbox still holds is handed to its next writer (`handover`).
   */
  yielding: Schema.Boolean,
});

type Context = typeof ContextSchema.Type;

/**
 * What a stopping ship hands its next writer in the process: the host events and hooks its inbox admitted and never took
 * up, oldest first, and what each queued input is. Commands and new seals are not handed over: their callers hear the
 * writer stopped, and ask again.
 */
export const HandoverSchema = Schema.Struct({
  inbox: Schema.Array(JobSchema),
  kinds: Schema.Record(MessageID, InboxKindSchema),
});

export type Handover = typeof HandoverSchema.Type;

/**
 * The jobs a ship leaves its next writer as it stops, which that writer takes up as its own: host events and hooks, with
 * no caller. The inbox, and, when the ship was stopped while still reading the stored ship for the job in hand
 * (`unstarted`: nothing of it written yet), that job first.
 */
export const handover = (context: Context, unstarted: boolean): Handover => ({
  inbox: [
    ...(unstarted && context.job !== undefined ? [context.job] : []),
    ...context.inbox,
  ].flatMap((job) =>
    isHookJob(job.kind)
      ? [
          JobSchema.make({
            inquired: job.inquired,
            kind: job.kind,
            label: job.label,
            trigger: job.trigger,
          }),
        ]
      : []
  ),
  kinds: context.kinds,
});

/** A write an effect made: the ship, whether events act on it, and its number. */
const CommittedSchema = Schema.Struct({
  owned: Schema.Boolean,
  ship: Ship,
  version: Schema.Finite,
});

type Committed = typeof CommittedSchema.Type;

/** The state inputs of `progress`'s working states: what each one works on. */
const Inputs = {
  attaching: Schema.Struct({ seal: TriggerFields.sealed.seal, write: Ship }),
  attributing: Schema.Struct({
    ...AtFields,
    fallback: Schema.optional(Ship),
    ship: Ship,
    terminal: Schema.Boolean,
    write: Schema.optional(Ship),
  }),
  blocking: Schema.Struct({ known: Ship, origin: MessageID, ship: Ship }),
  checkpointing: Schema.Struct({
    at: Schema.Finite,
    id: MessageID,
    plan: Schema.toType(PlanSchema),
    ship: Ship,
  }),
  classifying: Schema.Struct({ ...SettledSchema.fields, ship: Ship }),
  committing: Schema.Struct({
    status: Schema.optional(Schema.String),
    write: Ship,
  }),
  confirming: Schema.Struct({ ...AtFields, ship: Ship }),
  deciding: Schema.Struct({
    base: Schema.optional(Ship),
    mode: Schema.Union([AdvanceMode, StartMode]),
  }),
  inquiring: Schema.Struct({ at: Schema.Finite, id: MessageID, ship: Ship }),
  linking: Schema.Struct({
    failure: Schema.optional(Schema.String),
    write: Schema.optional(Ship),
  }),
  proving: Schema.Struct({
    failed: Schema.optional(Schema.String),
    ship: Ship,
    write: Schema.optional(Ship),
  }),
  reconciling: Schema.Struct({ ...AtFields, ship: Ship }),
  refusing: Schema.Struct({ refusal: RefusalSchema }),
  repairing: Schema.Struct({
    seal: TriggerFields.sealed.seal,
    why: Schema.optional(Schema.String),
  }),
  submitting: Schema.Struct({
    id: MessageID,
    intent: Ship,
    manual: Schema.Boolean,
    submitted: Ship,
    text: Schema.String,
  }),
};

// ---------- where a job goes next ----------
/** The job the machine runs now; an internal one stands in when none was recorded. */
const jobOf = (context: Context) =>
  context.job ??
  JobSchema.make({
    inquired: false,
    kind: "internal",
    label: `ship ${context.sessionID}`,
    trigger: ReconcileTrigger.make({}),
  });

/** Adopts a write if it is newer than the one adopted last. */
const adopt = (context: Context, write: Committed | undefined) =>
  write && write.version > context.version
    ? {
        ...context,
        owned: write.owned,
        ship: write.ship,
        version: write.version,
      }
    : context;

/** The resting state the stored ship maps to. */
const restingFor = (ship: ShipState | undefined) => {
  if (!ship) {
    return "resting.absent" as const;
  }

  if (isWaiting(ship)) {
    return "resting.driving.waiting" as const;
  }

  if (isActive(ship)) {
    if (!ship.inbox && ship.wokeAt !== undefined) {
      return "resting.driving.active.wokenByNotice" as const;
    }

    return !ship.inbox && Object.keys(ship.awaiting ?? {}).length
      ? ("resting.driving.active.parkedForChildren" as const)
      : ("resting.driving.active.executing" as const);
  }

  if (isPaused(ship)) {
    return queued(ship)
      ? ("resting.paused.pending" as const)
      : ("resting.paused.clear" as const);
  }

  return "resting.complete" as const;
};

/**
 * Whether a restored ship reconciles as soon as it rests: a running ship of this location a prior boot drove, whose
 * callbacks this boot never heard, is reconciled from the host's record at once (never resent). One whose admission the
 * prior boot left uncertain waits for the watch instead: confirming it is final (an input the history does not show
 * pauses the ship, and Ship never resends it), so the host gets the watch's interval to deliver an input it may still
 * hold queued after the restart.
 */
const restoresDue = (
  owned: boolean,
  run: typeof RunSchema.Type,
  ship: ShipState | undefined
) =>
  owned &&
  ship !== undefined &&
  isRunning(ship) &&
  ship.boot !== run.boot &&
  !ship.admitting;

/** Whether the session's deletion waits in the inbox: it goes before anything else. */
const deleting = (context: Context) =>
  context.inbox.some((job) => isDeletedTrigger(job.trigger));

/**
 * A job still reading the host's or the review's record gives way to the session's deletion at once: it writes nothing
 * it would have to finish, and its caller hears that the ship is gone.
 */
const giveWay = (context: Context) =>
  deleting(context) ? ({ context, target: "abandoning" } as const) : undefined;

/** Back to rest: the job's effect already answered it. */
const restored = (context: Context) =>
  ({ context: { ...context, job: undefined }, target: "restore" }) as const;

/** The job ends without a write: its caller hears success. */
const finished = (context: Context) =>
  ({ context, target: "answering" }) as const;

/** The command is refused: its caller hears why. */
const refused = (context: Context, refusal: typeof RefusalSchema.Type) =>
  ({ context, input: { refusal }, target: "refusing" }) as const;

/** Stores `write`; a manual command then answers with `status` instead of success. A pending deletion wins instead. */
const commit = (context: Context, write: ShipState, status?: string) =>
  deleting(context)
    ? ({ context, target: "abandoning" } as const)
    : ({ context, input: { status, write }, target: "committing" } as const);

/** Stores `write`, if the job decided one; else the job ends. */
const settleWith = (context: Context, write: ShipState | undefined) =>
  write ? commit(context, write) : finished(context);

/** Rests after an effect that answered its job, adopting what it wrote. */
const rested = (context: Context, write: Option.Option<Committed>) =>
  restored(adopt(context, Option.getOrUndefined(write)));

/**
 * Whether the caller of the command in hand cancelled it: it still stops safely before it writes its intent. Only a
 * command stops for its caller: a host event or hook carries what happened, which a ship must take in even when its
 * sender stopped waiting for the answer.
 */
const callerCancelled = (context: Context) => {
  const { requestId, trigger } = jobOf(context);

  return (
    TriggerSchema.isAnyOf(["Command"])(trigger) &&
    requestId !== undefined &&
    context.cancelled === requestId
  );
};

/** A command whose inquiry into its queued input is still running: its commits do not answer it. */
const inquiring = (context: Context) => {
  const job = jobOf(context);

  return TriggerSchema.isAnyOf(["Command"])(job.trigger) && !job.inquired;
};

/** The ship's own queued input was delivered: a checkpoint may already hide a plan's marker, so the history says first. */
const deliveredOwn = (context: Context, ship: ShipState, at: Settled) =>
  ship.plan?.id === at.id
    ? ({
        context,
        input: { at: at.at, id: at.id, plan: ship.plan, ship },
        target: "checkpointing",
      } as const)
    : commit(context, delivered(ship, at.id, at.at));

/** Decides the next step: a new ship's kickoff, or the step after `from`, the ship whose turn is used up. */
const advance = (context: Context, mode: AdvanceMode | StartMode) =>
  ({
    context,
    input: { base: context.ship, mode },
    target: "deciding",
  }) as const;

/** The input's turn succeeded and is used up; a delivered plan never rendered did not drive it. */
const succeeded = (context: Context, ship: ShipState) => {
  if (ship.plan && !ship.plan.rendered) {
    return commit(context, paused(ship, noProvenance));
  }

  // Consume this input's successful execution before deciding or waiting for a child result.
  const used = consumed(ship);

  return Object.keys(used.awaiting ?? {}).length
    ? commit(context, used)
    : advance(
        context,
        AdvanceMode.make({ from: used, manual: false, pausesOnDefect: true })
      );
};

/**
 * Asks what the host's history proves about `ship`'s input, storing `write` first. A ship this instance drove is
 * attributed as its live callbacks are; a prior instance's is recovered.
 */
const prove = (
  context: Context,
  ship: ShipState,
  at: number,
  failed: string | undefined,
  write?: ShipState
) =>
  ship.boot === context.run.boot
    ? ({
        context,
        input: { at, failed, ship, terminal: false, write },
        target: "attributing",
      } as const)
    : ({
        context,
        input: { failed, ship, write },
        target: "proving",
      } as const);

/** What the history proves about a prior instance's ship: unproven waits, untraced or a reason stops, else blockers. */
const recovered = (context: Context, ship: ShipState, proof: Proof) => {
  const ours = claimed(settled(ship), context.run.boot, context.run.pid);

  if (isUnproven(proof)) {
    return finished(context);
  }

  if (isUntraced(proof)) {
    return commit(context, paused(ours, proof.reason));
  }

  const known = traced(ours, proof.origin);

  return proof.reason
    ? commit(context, paused(known, proof.reason))
    : ({
        context,
        input: { known, origin: proof.origin, ship },
        target: "blocking",
      } as const);
};

/** Stop or forget: the ship's record is dropped, unless an input it names may still be queued. */
const cleared = (
  context: Context,
  command: ShipCommand,
  pending: string | undefined
) => {
  if (isForget(command) ? !pending || command.id !== pending : pending) {
    return refused(
      context,
      ShipCommandRefused.make({
        message: pending
          ? cancelFirst(pending)
          : "No undelivered ship input to forget.",
      })
    );
  }

  return { context: { ...context, kinds: {} }, target: "dropping" } as const;
};

/** Resume: a paused ship of this location, whose attachments were delivered, decides its next step anew. */
const resuming = (context: Context, state: ShipState | undefined) => {
  if (!state || !isPaused(state)) {
    return refused(
      context,
      ShipCommandRefused.make({
        message: "No paused Directorate ship to resume.",
      })
    );
  }

  if (state.location !== context.run.location) {
    return refused(
      context,
      ShipElsewhere.make({
        message:
          "This ship belongs to its original OpenCode location. Start a new ship here instead.",
      })
    );
  }

  return state.needsAttachments
    ? refused(context, ShipCommandRefused.make({ message: restartAttached }))
    : advance(
        context,
        AdvanceMode.make({
          from: resumed(state, context.run),
          manual: true,
          pausesOnDefect: false,
        })
      );
};

/**
 * A command acting on the ship as stored, once any queued input it still named has been checked. A command whose caller
 * cancelled stops here, at the latch, before its own write, removal, or submission; what its inquiry found the host
 * did is already stored.
 */
const act = (context: Context, command: ShipCommand, attachments: boolean) => {
  const current = { ...context, job: { ...jobOf(context), inquired: true } };
  const { ship: state } = context;
  const pending = state && queued(state);

  if (callerCancelled(context)) {
    return finished(current);
  }

  const refuse = (message: string) =>
    refused(current, ShipCommandRefused.make({ message }));

  if (clears(command)) {
    return cleared(current, command, pending);
  }

  if (pending) {
    return refuse(cancelFirst(pending));
  }

  if (isPause(command)) {
    return state && isActive(state)
      ? commit(current, paused(state, "Paused by the user."))
      : refuse("No active Directorate ship to pause.");
  }

  if (state && isActive(state)) {
    return refuse("A Directorate ship is already active in this session.");
  }

  if (context.fromAgent) {
    return refused(current, ShipElsewhere.make({ message: fromAgent }));
  }

  if (isResume(command)) {
    return resuming(current, state);
  }

  if (isRecheck(command)) {
    return refuse(
      "/directorate-ship starts a new review. Use /directorate-review --recheck to re-check an existing seal."
    );
  }

  return isStart(command)
    ? advance(
        current,
        StartMode.make({ attachments, request: command.request })
      )
    : finished(current);
};

/** A command's first look at the ship: refusals that need nothing more, then its inquiry into a queued input. */
const commanded = (
  context: Context,
  trigger: CommandTrigger,
  elsewhere: boolean
) => {
  const { attachments, command } = trigger;
  const { ship } = context;

  if (isStatus(command)) {
    return refused(
      context,
      ShipStatus.make({
        message: ship ? describe(ship) : "No Directorate ship in this session.",
      })
    );
  }

  if (elsewhere) {
    return refused(
      context,
      ShipElsewhere.make({
        message:
          "Run this command from the session's current OpenCode location.",
      })
    );
  }

  // Forget discards exactly the input the user names, as Ship last recorded it.
  const id =
    !isForget(command) && ship && ship.location === context.run.location
      ? queued(ship)
      : undefined;

  return id && ship
    ? ({
        context,
        input: { at: context.now, id, ship },
        target: "inquiring",
      } as const)
    : act(context, command, attachments);
};

/** An inbox item settled. The ship's own input settles whatever its status; another may hand control back. */
const settledInbox = (context: Context, event: Settled) => {
  const ship = context.owned ? context.ship : undefined;

  if (!ship) {
    return finished(context);
  }

  const { [event.id]: taken, ...kinds } = context.kinds;
  const current = { ...context, kinds };

  if (ship.inbox?.id !== event.id) {
    const notice = ship.notices?.[event.id];
    const kind = taken ?? (notice ? { child: notice } : undefined);

    if (event.delivered && yieldsTo(ship)) {
      if (kind === undefined) {
        return {
          context: current,
          input: { ...event, ship },
          target: "classifying",
        } as const;
      }

      if (isUserKind(kind)) {
        return commit(current, paused(ship, handoff));
      }
    }

    return settleWith(current, noticeSettled(ship, kind, event));
  }

  if (ship.inbox.deliveredAt !== undefined) {
    return finished(current);
  }

  if (!event.delivered) {
    return commit(current, unqueued(ship, cancelled));
  }

  // The primary hook can run before the stream supplies proof of exact promotion.
  return deliveredOwn(current, ship, event);
};

/** The session's execution ended at `at`, failing for `reason` if it did not succeed. */
const terminal = (context: Context, at: number, reason: string | undefined) => {
  const ship = context.owned ? context.ship : undefined;

  if (!ship || !isRunning(ship)) {
    return finished(context);
  }

  // This instance did not see the whole turn: the host's record decides, including how the turn ended.
  if (ship.boot !== context.run.boot) {
    return {
      context,
      input: { at: context.now, failed: reason, ship },
      target: "reconciling",
    } as const;
  }

  // The host does not attribute a busy period to any one queued input, but its history may show the input was promoted,
  // its delivery callback missed, and how its turns ended; otherwise the outcome is only noted.
  if (isWaiting(ship)) {
    return {
      context,
      input: {
        at,
        failed: reason,
        fallback: reason === undefined ? undefined : hostFailed(ship, reason),
        ship,
        terminal: true,
      },
      target: "attributing",
    } as const;
  }

  if (!drove(ship, at)) {
    return finished(context);
  }

  if (reason !== undefined) {
    return commit(context, paused(ship, reason));
  }

  // A success is attributed only if no turn since the input failed unseen and no user's input came after it.
  return {
    context,
    input: { at, ship, terminal: true },
    target: "attributing",
  } as const;
};

/** A new seal its Liaison sealed for the ship: the kickoff's first review, or the exact re-check of its tip. */
const sealedFor = (context: Context, trigger: SealedTrigger) => {
  const state = context.owned ? context.ship : undefined;

  if (!state || isComplete(state)) {
    return finished(context);
  }

  const tip = state.chain.at(-1);

  if (trigger.ship) {
    if (trigger.ship !== state.id || tip || !isReviewStep(state.step)) {
      return finished(context);
    }

    const request = parseRequest(state.request);

    if (
      Result.isFailure(request) ||
      (request.success.scope && trigger.scope !== request.success.scope)
    ) {
      return commit(
        context,
        paused(
          state,
          "The initial ship seal did not use its requested --scope."
        )
      );
    }
  } else if (
    !tip ||
    trigger.recheckOf !== tip ||
    !(isFinishStep(state.step) || rechecks(state.step, tip))
  ) {
    return finished(context);
  }

  // The seal names its ship first, so the review stays the ship's even once this record is stopped or replaced.
  return {
    context,
    input: { seal: trigger.seal, write: joined(state, trigger.seal) },
    target: "attaching",
  } as const;
};

/**
 * A render's verdict on plan `plan`, left for `progress` to write once it rests; that job answers render `requestId`.
 * While a submission is in flight a render changes nothing but the plan's render: the verdict is dropped, and the render
 * is answered at once. The plan's marker stays inert either way.
 */
const ruled = (
  context: Context,
  requestId: RequestId,
  plan: typeof MessageID.Type,
  verdict: Verdict
) =>
  context.sending
    ? undefined
    : {
        ...context,
        rulings: [
          ...context.rulings,
          JobSchema.make({
            inquired: false,
            kind: "render",
            label: `could not apply a render to the ship in ${context.sessionID}`,
            requestId,
            trigger: RenderedTrigger.make({ plan, verdict }),
          }),
        ],
      };

/** Writes a render's verdict onto the ship as stored, if it still runs that plan; one rendered since keeps it. */
const rendered = (
  context: Context,
  running: ShipState | undefined,
  plan: typeof MessageID.Type,
  verdict: Verdict
) => {
  const current = running?.plan?.id === plan ? running : undefined;

  if (!current) {
    return finished(context);
  }

  return VerdictSchema.match(verdict, {
    Pause: ({ reason }) => commit(context, paused(current, reason)),
    Unplan: () =>
      current.plan?.rendered
        ? finished(context)
        : commit(context, unplanned(current)),
    Unqueue: ({ reason }) => commit(context, unqueued(current, reason)),
  });
};

/**
 * Routes the job just read: each trigger as the old callbacks handled it, on the ship as stored now. A reconciliation
 * that finds an attach a stop left unfinished (`attaching`, its seal) repairs it first, and reconciles a running ship
 * once more after.
 */
const route = (
  context: Context,
  elsewhere: boolean,
  attaching: typeof TriggerFields.sealed.seal.Type | undefined
) => {
  const visible = context.owned ? context.ship : undefined;
  const running = visible && isRunning(visible) ? visible : undefined;

  return TriggerSchema.match(jobOf(context).trigger, {
    Command: (trigger) => commanded(context, trigger, elsewhere),
    // The deletion is taken up at rest, never routed.
    Deleted: () => finished(context),
    Enqueued: ({ id, kind }) => {
      if (!running) {
        return finished(context);
      }

      const current = { ...context, kinds: { ...context.kinds, [id]: kind } };

      // A notice outlives a reload: its cancellation must still pause the ship that waits on it.
      return Predicate.isObject(kind)
        ? commit(current, noticeQueued(running, id, kind.child))
        : finished(current);
    },
    Idle: ({ seen }) =>
      running && Object.keys(seen).length
        ? commit(context, awaited(running, seen))
        : finished(context),
    Moved: () =>
      running ? commit(context, paused(running, relocated)) : finished(context),
    Reconcile: ({ failed }) => {
      if (attaching !== undefined) {
        return {
          context: {
            ...context,
            due: { reconcile: context.due.reconcile || running !== undefined },
          },
          input: { seal: attaching },
          target: "repairing",
        } as const;
      }

      return running
        ? ({
            context,
            input: { at: context.now, failed, ship: running },
            target: "reconciling",
          } as const)
        : finished(context);
    },
    Rendered: ({ plan, verdict }) => rendered(context, running, plan, verdict),
    Sealed: (trigger) => sealedFor(context, trigger),
    Settled: ({ at, delivered: isDelivered, id }) =>
      settledInbox(context, { at, delivered: isDelivered, id }),
    Terminal: ({ at, reason }) => terminal(context, at, reason),
  });
};

/**
 * Admits a job in any state: it records its request for the Mailroom and joins the inbox, which `resting` takes up in
 * order, so the job runs as soon as the ship rests, or at once if it does.
 */
const queue = (
  context: Context,
  requestId: RequestId,
  kind: typeof JobSchema.Type.kind,
  label: string,
  trigger: typeof TriggerSchema.Type
) => ({
  context: {
    ...context,
    accepted: requestId,
    inbox: [
      ...context.inbox,
      JobSchema.make({ inquired: false, kind, label, requestId, trigger }),
    ],
  },
});

/** An effect died outside its own handling: the job's caller hears a defect, and the ship rests. */
const aborted = (context: Context) =>
  ({ context: { ...context, sending: false }, target: "aborting" }) as const;

const Leaf = {};

export const shipMachine = setupEffect({
  actions: {
    abort: ({ job }) =>
      ShipDesk.use((desk) =>
        desk.finish(
          job,
          Exit.die(new Error("The ship's work failed unexpectedly."))
        )
      ),
    done: ({ job }) =>
      ShipDesk.use((desk) => desk.finish(job, Exit.succeed(true))),
    refuse: ({ job, refusal }) =>
      ShipDesk.use((desk) => desk.finish(job, Exit.fail(refusal))),
    supersede: ({ job }) => ShipDesk.use((desk) => desk.supersede(job)),
    unrendered: ({ requestId }) =>
      ShipDesk.use((desk) =>
        desk.replies.renders
          .reply(requestId, Exit.succeed(Option.none()))
          .pipe(Effect.asVoid)
      ),
  },
  actors: {
    attached,
    attribution,
    blocked,
    checkpointed,
    classified,
    committed,
    confirmed,
    decided,
    dropped,
    inquired,
    linked,
    load,
    probed,
    promoted,
    recovery,
    renderCommitted,
    repaired,
    replanned,
    submitted,
  },
  delays: { watch: () => WATCH_MS },
  schemas: {
    actions: {
      abort: { params: Schema.Struct({ job: JobSchema }) },
      done: { params: Schema.Struct({ job: JobSchema }) },
      refuse: {
        params: Schema.Struct({ job: JobSchema, refusal: RefusalSchema }),
      },
      supersede: { params: Schema.Struct({ job: JobSchema }) },
      unrendered: { params: Schema.Struct(Requested) },
    },
    context: ContextSchema,
    events: {
      COMMAND: Schema.Struct({ ...TriggerFields.command, ...Requested }),
      DELETED: Schema.Struct(Requested),
      ENQUEUED: Schema.Struct({ ...TriggerFields.enqueued, ...Requested }),
      IDLE: Schema.Struct({ ...TriggerFields.idle, ...Requested }),
      MOVED: Schema.Struct(Requested),
      RECONCILE: Schema.Struct({}),
      RENDER_PLAN: RenderRequestSchema,
      SEALED: Schema.Struct({ ...TriggerFields.sealed, ...Requested }),
      SETTLED: Schema.Struct({ ...TriggerFields.settled, ...Requested }),
      TERMINAL: Schema.Struct({ ...TriggerFields.terminal, ...Requested }),
      YIELD: Schema.Struct({}),
      cancel: Schema.Struct(Requested),
    },
    input: Schema.Struct({
      /** A stop left an attach unfinished: the restored ship repairs it first. */
      attaching: Schema.Boolean,
      /** What the ship's last writer in the process handed over: its inbox, taken up first, and the inputs' kinds. */
      handed: HandoverSchema,
      /** A job its last writer was cut off in: the restored ship reconciles from the host's record first. */
      owed: Schema.Boolean,
      owned: Schema.Boolean,
      run: RunSchema,
      sessionID: SessionID,
      ship: Schema.optional(Ship),
    }),
    internalEvents: { GONE: Schema.Struct({}) },
  },
  states: {
    gone: Leaf,
    live: {
      states: {
        context: {
          states: {
            checking: { schemas: { input: RenderRequestSchema } },
            committingRender: {
              schemas: {
                input: Schema.Struct({
                  ...Requested,
                  base: Ship,
                  render: Schema.Boolean,
                  text: Schema.optional(Schema.String),
                }),
              },
            },
            idle: Leaf,
            replanning: {
              schemas: {
                input: Schema.Struct({
                  ...Requested,
                  base: Ship,
                  userTurn: Schema.Boolean,
                }),
              },
            },
          },
        },
        progress: {
          states: {
            abandoning: Leaf,
            aborting: Leaf,
            answering: Leaf,
            attaching: { schemas: { input: Inputs.attaching } },
            attributing: { schemas: { input: Inputs.attributing } },
            blocking: { schemas: { input: Inputs.blocking } },
            checkpointing: { schemas: { input: Inputs.checkpointing } },
            classifying: { schemas: { input: Inputs.classifying } },
            committing: { schemas: { input: Inputs.committing } },
            confirming: { schemas: { input: Inputs.confirming } },
            deciding: { schemas: { input: Inputs.deciding } },
            dropping: Leaf,
            inquiring: { schemas: { input: Inputs.inquiring } },
            linking: { schemas: { input: Inputs.linking } },
            loading: Leaf,
            proving: { schemas: { input: Inputs.proving } },
            reconciling: { schemas: { input: Inputs.reconciling } },
            refusing: { schemas: { input: Inputs.refusing } },
            repairing: { schemas: { input: Inputs.repairing } },
            resting: {
              states: {
                absent: Leaf,
                complete: Leaf,
                driving: {
                  states: {
                    active: {
                      states: {
                        executing: Leaf,
                        parkedForChildren: Leaf,
                        wokenByNotice: Leaf,
                      },
                    },
                    waiting: Leaf,
                  },
                },
                paused: { states: { clear: Leaf, pending: Leaf } },
              },
            },
            restore: Leaf,
            submitting: { schemas: { input: Inputs.submitting } },
          },
        },
        watch: { states: { armed: Leaf } },
      },
    },
    yielded: Leaf,
  },
}).createMachine({
  context: ({ input }) => ({
    accepted: undefined,
    attachPending: input.attaching,
    cancelled: undefined,
    due: {
      reconcile:
        input.attaching ||
        input.owed ||
        restoresDue(input.owned, input.run, input.ship),
    },
    fromAgent: false,
    inbox: input.handed.inbox,
    job: undefined,
    kinds: input.handed.kinds,
    now: 0,
    owned: input.owned,
    renders: [],
    rulings: [],
    run: input.run,
    sending: false,
    sessionID: input.sessionID,
    ship: input.ship,
    version: 0,
    yielding: false,
  }),
  id: "ship",
  initial: "live",
  on: {
    /**
     * The Station's gap: the host's event stream restarted, and whatever it missed is reconciled from the host's record
     * once `progress` rests. Heard in every state: a job in flight leaves it due, coalesced with any reconciliation
     * already due, and `resting` takes it up as soon as the job ends.
     */
    RECONCILE: ({ context }) => ({
      context: { ...context, due: { reconcile: true } },
    }),
    /** A caller stopped waiting: its job still finishes, and its answer is dropped. */
    cancel: ({ context, event }) => ({
      context: { ...context, cancelled: event.requestId },
    }),
  },
  states: {
    /** The ship was deleted, with its session or by stop or forget. */
    gone: { type: "final" },
    live: {
      // Every job-starting event is admitted in any state and queued: `resting` takes the inbox up in order.
      on: {
        COMMAND: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "command",
            "ship command failed",
            CommandTrigger.make({
              attachments: event.attachments,
              command: event.command,
            })
          ),
        DELETED: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "hook",
            "could not remove ship for deleted session",
            DeletedTrigger.make({})
          ),
        ENQUEUED: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "hook",
            "could not record ship inbox enqueue",
            EnqueuedTrigger.make({ id: event.id, kind: event.kind })
          ),
        GONE: { target: "gone" },
        IDLE: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "hook",
            "ship idle hook failed",
            IdleTrigger.make({ seen: event.seen })
          ),
        MOVED: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "hook",
            "could not pause ship after moving session",
            MovedTrigger.make({})
          ),
        SEALED: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "event",
            "could not associate seal with ship",
            SealedTrigger.make({
              recheckOf: event.recheckOf,
              scope: event.scope,
              seal: event.seal,
              ship: event.ship,
            })
          ),
        SETTLED: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "hook",
            "could not handle ship inbox delivery",
            SettledTrigger.make({
              at: event.at,
              delivered: event.delivered,
              id: event.id,
            })
          ),
        TERMINAL: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "hook",
            "could not settle ship session execution",
            TerminalTrigger.make({ at: event.at, reason: event.reason })
          ),
        /**
         * The ship is being stopped (a handover, an eviction, a drain): the job in hand finishes and the ship stops at
         * rest, taking up nothing more; its next writer takes up what the inbox still holds.
         */
        YIELD: ({ context }) => ({ context: { ...context, yielding: true } }),
      },
      states: {
        context: {
          initial: "idle",
          on: {
            // A request that arrives while another is answered waits its turn.
            RENDER_PLAN: ({ context, event }) => ({
              context: { ...context, renders: [...context.renders, event] },
            }),
          },
          states: {
            /** The marker is rendered only once its plan is checked against the stored ship and the host's history. */
            checking: {
              invoke: {
                input: ({ context, input }) => ({
                  entries: input.entries,
                  requestId: input.requestId,
                  sessionID: context.sessionID,
                }),
                onDone: ({ actions, context, event, self }, enq) => {
                  const { input, value } = event.output;
                  const { requestId } = input;

                  if (Option.isNone(value)) {
                    return { target: "idle" };
                  }

                  const found = value.value;
                  const plan = found?.base.plan;

                  if (!found || !plan) {
                    enq(actions.unrendered, { requestId, self });

                    return { target: "idle" };
                  }

                  const { base } = found;

                  /** Leaves `verdict` to `progress`, which answers the render once it is written. */
                  const rule = (verdict: Verdict) => {
                    const ruling = ruled(context, requestId, plan.id, verdict);

                    if (!ruling) {
                      enq(actions.unrendered, { requestId, self });
                    }

                    return {
                      context: ruling ?? context,
                      target: "idle",
                    } as const;
                  };

                  const request = requestFor(
                    input.entries,
                    plan.id,
                    plan.origin
                  );

                  const isPromoted =
                    request.listed ||
                    base.inbox?.deliveredAt !== undefined ||
                    found.promoted;

                  // Completed checkpoints come from stored history, not the speculative compaction request.
                  if (isPromoted && found.hidden) {
                    return rule(UnqueueVerdict.make({ reason: compacted }));
                  }

                  if (!isPromoted || !request.listed) {
                    enq(actions.unrendered, { requestId, self });

                    return { target: "idle" };
                  }

                  const reason = request.originFirst
                    ? found.superseded
                    : noProvenance;

                  if (reason) {
                    return rule(PauseVerdict.make({ reason }));
                  }

                  // A plan that waited out a reload or restart may be for a tree that has since moved.
                  if (!plan.rendered && base.boot !== context.run.boot) {
                    return {
                      input: { base, requestId, userTurn: request.userTurn },
                      target: "replanning",
                    };
                  }

                  if (!request.userTurn) {
                    enq(actions.unrendered, { requestId, self });

                    return { target: "idle" };
                  }

                  // Rendering proves nothing about the turn; it only marks the plan rendered the first time.
                  return {
                    input: {
                      base,
                      render: !plan.rendered,
                      requestId,
                      text: plan.text,
                    },
                    target: "committingRender",
                  };
                },
                onError: { target: "idle" },
                src: "promoted",
              },
            },
            /** The render's write, if it still applies, then its answer. */
            committingRender: {
              invoke: {
                input: ({ context, input }) => ({
                  base: input.base,
                  render: input.render,
                  requestId: input.requestId,
                  sessionID: context.sessionID,
                  text: input.text,
                }),
                onDone: ({ context, event }) => ({
                  context: adopt(context, Option.getOrUndefined(event.output)),
                  target: "idle",
                }),
                onError: { target: "idle" },
                src: "renderCommitted",
              },
            },
            idle: {
              always: ({ context }) => {
                const [next, ...rest] = context.renders;

                return next
                  ? {
                      context: { ...context, renders: rest },
                      input: next,
                      target: "checking",
                    }
                  : undefined;
              },
              on: {
                RENDER_PLAN: ({ event }) => ({
                  input: { entries: event.entries, requestId: event.requestId },
                  target: "checking",
                }),
              },
            },
            /** A stale plan's marker is left inert, and the settled turn is reassessed. */
            replanning: {
              invoke: {
                input: ({ context, input }) => ({
                  base: input.base,
                  requestId: input.requestId,
                  sessionID: context.sessionID,
                  userTurn: input.userTurn,
                }),
                onDone: ({ actions, context, event, self }, enq) => {
                  const { input, value } = event.output;
                  const { base, requestId } = input;
                  const { plan } = base;

                  if (Option.isNone(value)) {
                    return { target: "idle" };
                  }

                  if (!plan) {
                    enq(actions.unrendered, { requestId, self });

                    return { target: "idle" };
                  }

                  if (!value.value) {
                    const ruling = ruled(
                      context,
                      requestId,
                      plan.id,
                      UnplanVerdict.make({})
                    );

                    if (!ruling) {
                      enq(actions.unrendered, { requestId, self });
                    }

                    return { context: ruling ?? context, target: "idle" };
                  }

                  if (!input.userTurn) {
                    enq(actions.unrendered, { requestId, self });

                    return { target: "idle" };
                  }

                  return {
                    input: {
                      base,
                      render: !plan.rendered,
                      requestId,
                      text: plan.text,
                    },
                    target: "committingRender",
                  };
                },
                onError: { target: "idle" },
                src: "replanned",
              },
            },
          },
        },
        progress: {
          initial: "restore",
          states: {
            /** A job still reading gave way to the session's deletion: its caller hears that the ship is gone. */
            abandoning: {
              always: ({ context }) => restored(context),
              entry: ({ actions, context, self }, enq) => {
                enq(actions.supersede, { job: jobOf(context), self });
              },
            },
            /** A job's effect died outside its own handling: its caller hears a defect, and the ship rests. */
            aborting: {
              always: ({ context }) => restored(context),
              entry: ({ actions, context, self }, enq) => {
                enq(actions.abort, { job: jobOf(context), self });
              },
            },
            /** The job ends without a write: its caller hears success. */
            answering: {
              always: ({ context }) => restored(context),
              entry: ({ actions, context, self }, enq) => {
                enq(actions.done, { job: jobOf(context), self });
              },
            },
            /**
             * Records the attach of the new seal, then asks its review to stamp it for the ship, interruptibly and
             * within a deadline. A stamp known to have landed is added to the chain; otherwise the review's own record
             * says what happened.
             */
            attaching: {
              always: ({ context }) => giveWay(context),
              invoke: {
                input: ({ context, input }) => ({
                  job: jobOf(context),
                  seal: input.seal,
                  sessionID: context.sessionID,
                  write: input.write,
                }),
                onDone: ({ context, event }) => {
                  const { failure, input } = event.output;

                  return failure === undefined
                    ? ({
                        context: { ...context, attachPending: false },
                        input: { write: input.write },
                        target: "linking",
                      } as const)
                    : ({
                        context,
                        input: { seal: input.seal, why: failure },
                        target: "repairing",
                      } as const);
                },
                onError: ({ context }) => aborted(context),
                src: "attached",
              },
              tags: ["busy"],
            },
            /**
             * What the history proves about the input of a ship this instance drives. A proven delivery counts even
             * when its callback was missed, and a turn since it that failed, or a user's input, stops the ship even
             * when its callback was missed. Without proof, a terminal callback for a delivered input still attributes
             * its turn; nothing else does.
             */
            attributing: {
              always: ({ context }) => giveWay(context),
              invoke: {
                input: ({ context, input }) => ({
                  ...input,
                  job: jobOf(context),
                  sessionID: context.sessionID,
                }),
                onDone: ({ context, event }) => {
                  const { input, value } = event.output;

                  if (Option.isNone(value)) {
                    return restored(context);
                  }

                  const { proof, written } = value.value;
                  const current = adopt(context, written);
                  const ship = written?.ship ?? input.ship;

                  if (isTraced(proof)) {
                    const known = isWaiting(ship)
                      ? delivered(ship, proof.origin, input.at)
                      : ship;

                    return proof.reason
                      ? commit(current, paused(known, proof.reason))
                      : succeeded(current, known);
                  }

                  return input.terminal && !isWaiting(ship)
                    ? succeeded(current, ship)
                    : settleWith(current, input.fallback);
                },
                onError: ({ context }) => aborted(context),
                src: "attribution",
              },
              tags: ["busy"],
            },
            /** The proven turn succeeded: an awaited subagent or the review's Liaison may still hold the next step back. */
            blocking: {
              always: ({ context }) => giveWay(context),
              invoke: {
                input: ({ context, input }) => ({
                  ...input,
                  job: jobOf(context),
                  sessionID: context.sessionID,
                }),
                onDone: ({ context, event }) => {
                  const { input, value } = event.output;

                  if (Option.isNone(value)) {
                    return restored(context);
                  }

                  const hold = value.value;
                  const { known, ship } = input;

                  if (hold !== undefined) {
                    return isBusy(hold)
                      ? finished(context)
                      : commit(context, paused(known, BLOCKED[hold]));
                  }

                  // Recompute the next step from the seal and current tree, not the old prompt text.
                  return advance(
                    context,
                    AdvanceMode.make({
                      from:
                        ship.plan?.rendered === false
                          ? unplanned(known)
                          : known,
                      manual: false,
                      pausesOnDefect: false,
                    })
                  );
                },
                onError: ({ context }) => aborted(context),
                src: "blocked",
              },
              tags: ["busy"],
            },
            /** The ship's own marker was delivered: a checkpoint may already hide it. */
            checkpointing: {
              always: ({ context }) => giveWay(context),
              invoke: {
                input: ({ context, input }) => ({
                  ...input,
                  job: jobOf(context),
                  sessionID: context.sessionID,
                }),
                onDone: ({ context, event }) => {
                  const { input, value } = event.output;

                  if (Option.isNone(value)) {
                    return restored(context);
                  }

                  return commit(
                    context,
                    value.value
                      ? unqueued(input.ship, compacted)
                      : delivered(input.ship, input.id, input.at)
                  );
                },
                onError: ({ context }) => aborted(context),
                src: "checkpointed",
              },
              tags: ["busy"],
            },
            /** A delivered input of unknown kind: the user's hands control back, a notice may wake the ship. */
            classifying: {
              always: ({ context }) => giveWay(context),
              invoke: {
                input: ({ context, input }) => ({
                  ...input,
                  job: jobOf(context),
                  sessionID: context.sessionID,
                }),
                onDone: ({ context, event }) => {
                  const { input, value } = event.output;

                  if (Option.isNone(value)) {
                    return restored(context);
                  }

                  const kind = value.value;
                  const { ship } = input;

                  if (kind === undefined) {
                    return commit(
                      context,
                      paused(ship, unclassified(input.id))
                    );
                  }

                  return isUserKind(kind)
                    ? commit(context, paused(ship, handoff))
                    : settleWith(
                        context,
                        noticeSettled(ship, kind, {
                          at: input.at,
                          delivered: input.delivered,
                          id: input.id,
                        })
                      );
                },
                onError: ({ context }) => aborted(context),
                src: "classified",
              },
              tags: ["busy"],
            },
            /** Stores what the job decided; then the job ends, or a command goes on to act. */
            committing: {
              invoke: {
                input: ({ context, input }) => ({
                  answer: !inquiring(context),
                  job: jobOf(context),
                  sessionID: context.sessionID,
                  status: input.status,
                  write: input.write,
                }),
                onDone: ({ context, event }) => {
                  if (Option.isNone(event.output)) {
                    return restored(context);
                  }

                  const current = adopt(context, event.output.value);
                  const { trigger } = jobOf(current);

                  return inquiring(current) &&
                    TriggerSchema.isAnyOf(["Command"])(trigger)
                    ? act(current, trigger.command, trigger.attachments)
                    : restored(current);
                },
                onError: ({ context }) => aborted(context),
                src: "committed",
              },
              tags: ["busy"],
            },
            /** Recover a proven admission, but never reissue an input that may have been cancelled. */
            confirming: {
              always: ({ context }) => giveWay(context),
              invoke: {
                input: ({ context, input }) => ({
                  ...input,
                  job: jobOf(context),
                  sessionID: context.sessionID,
                }),
                onDone: ({ context, event }) => {
                  const { input, value } = event.output;

                  if (Option.isNone(value)) {
                    return restored(context);
                  }

                  const submittedShip = admitted(input.ship);
                  const { inbox, plan } = submittedShip;

                  if (!inbox || !plan) {
                    return commit(context, paused(submittedShip, noProvenance));
                  }

                  if (value.value.seen) {
                    return prove(
                      context,
                      submittedShip,
                      input.at,
                      input.failed,
                      submittedShip
                    );
                  }

                  return commit(
                    context,
                    value.value.superseded
                      ? unqueued(submittedShip, value.value.superseded)
                      : paused(submittedShip, unconfirmed)
                  );
                },
                onError: ({ context }) => aborted(context),
                src: "confirmed",
              },
              tags: ["busy"],
            },
            /** The next step, from the seal and the tree as they are now. */
            deciding: {
              always: ({ context }) => giveWay(context),
              invoke: {
                input: ({ context, input }) => ({
                  ...input,
                  job: jobOf(context),
                  sessionID: context.sessionID,
                }),
                onDone: ({ actions, context, event, self }, enq) => {
                  const { input, value } = event.output;

                  return DecisionSchema.match(value, {
                    // Advancing a consumed turn died: an active ship stops rather than leave a turn without a next step.
                    Fault: ({ message }) =>
                      input.base && isActive(input.base)
                        ? commit(context, paused(input.base, message))
                        : finished(context),
                    None: () => restored(context),
                    // Its caller cancelled: the latch stops it here, before an intent is written or anything is sent.
                    Submit: (decision) => {
                      if (deleting(context)) {
                        return { context, target: "abandoning" } as const;
                      }

                      if (callerCancelled(context)) {
                        return finished(context);
                      }

                      // A render's verdict left for a plan this submission replaces is moot: its request goes on now.
                      for (const ruling of context.rulings) {
                        if (ruling.requestId) {
                          enq(actions.unrendered, {
                            requestId: ruling.requestId,
                            self,
                          });
                        }
                      }

                      return {
                        context: { ...context, rulings: [], sending: true },
                        input: {
                          id: decision.id,
                          intent: decision.intent,
                          manual: decision.manual,
                          submitted: decision.submitted,
                          text: decision.text,
                        },
                        target: "submitting",
                      } as const;
                    },
                    Write: ({ ship, status }) => commit(context, ship, status),
                  });
                },
                onError: ({ context }) => aborted(context),
                src: "decided",
              },
              tags: ["busy"],
            },
            /** Removes the ship's record; the actor ends. */
            dropping: {
              invoke: {
                input: ({ context }) => ({
                  job: jobOf(context),
                  sessionID: context.sessionID,
                }),
                onDone: (_, enq) => {
                  enq.raise({ type: "GONE" });
                },
                onError: (_, enq) => {
                  enq.raise({ type: "GONE" });
                },
                src: "dropped",
              },
              tags: ["busy"],
            },
            /** A command checks first whether the input it still names as queued was delivered unseen. */
            inquiring: {
              always: ({ context }) => giveWay(context),
              invoke: {
                input: ({ context, input }) => ({
                  ...input,
                  job: jobOf(context),
                  sessionID: context.sessionID,
                }),
                onDone: ({ context, event }) => {
                  const { input, value } = event.output;
                  const { trigger } = jobOf(context);

                  if (Option.isNone(value)) {
                    return restored(context);
                  }

                  if (value.value) {
                    return deliveredOwn(context, input.ship, {
                      at: input.at,
                      delivered: true,
                      id: input.id,
                    });
                  }

                  return TriggerSchema.isAnyOf(["Command"])(trigger)
                    ? act(context, trigger.command, trigger.attachments)
                    : restored(context);
                },
                onError: ({ context }) => aborted(context),
                src: "inquired",
              },
              tags: ["busy"],
            },
            /** Stores the chain with its new seal, or the ship stopped, and removes the attach in flight. */
            linking: {
              invoke: {
                input: ({ context, input }) => ({
                  failure: input.failure,
                  job: jobOf(context),
                  sessionID: context.sessionID,
                  write: input.write,
                }),
                onDone: ({ context, event }) => rested(context, event.output),
                onError: ({ context }) => aborted(context),
                src: "linked",
              },
              tags: ["busy"],
            },
            /** Reads the stored ship for the job just admitted, then routes it. */
            loading: {
              always: ({ context }) => giveWay(context),
              invoke: {
                input: ({ context }) => ({
                  job: jobOf(context),
                  sessionID: context.sessionID,
                }),
                onDone: ({ context, event }) => {
                  if (Option.isNone(event.output)) {
                    return restored(context);
                  }

                  const loaded = event.output.value;

                  return route(
                    {
                      ...context,
                      fromAgent: loaded.session?.fromAgent ?? false,
                      now: loaded.now,
                      owned: loaded.owned,
                      ship: loaded.ship,
                    },
                    loaded.session?.elsewhere ?? false,
                    loaded.attaching
                  );
                },
                onError: ({ context }) => aborted(context),
                src: "load",
              },
              tags: ["busy"],
            },
            /** What the host recorded since a prior instance's input: anything unproven waits. */
            proving: {
              always: ({ context }) => giveWay(context),
              invoke: {
                input: ({ context, input }) => ({
                  ...input,
                  job: jobOf(context),
                  sessionID: context.sessionID,
                }),
                onDone: ({ context, event }) => {
                  const { input, value } = event.output;

                  if (Option.isNone(value)) {
                    return restored(context);
                  }

                  const { proof, written } = value.value;

                  return recovered(
                    adopt(context, written),
                    written?.ship ?? input.ship,
                    proof
                  );
                },
                onError: ({ context }) => aborted(context),
                src: "recovery",
              },
              tags: ["busy"],
            },
            /** The host's session record, before anything a prior instance left, or a callback missed, is trusted. */
            reconciling: {
              always: ({ context }) => giveWay(context),
              invoke: {
                input: ({ context, input }) => ({
                  ...input,
                  job: jobOf(context),
                  sessionID: context.sessionID,
                }),
                onDone: ({ context, event }) => {
                  const { input, value } = event.output;

                  if (Option.isNone(value)) {
                    return restored(context);
                  }

                  const { ship } = input;

                  const step = reconciliation(
                    ship,
                    context.run.boot,
                    value.value,
                    input.at
                  );

                  if (isRelocation(step)) {
                    return commit(context, paused(ship, relocated));
                  }

                  if (isWait(step)) {
                    return finished(context);
                  }

                  return isConfirmation(step)
                    ? ({
                        context,
                        input: { at: input.at, failed: input.failed, ship },
                        target: "confirming",
                      } as const)
                    : prove(context, ship, input.at, input.failed);
                },
                onError: ({ context }) => aborted(context),
                src: "probed",
              },
              tags: ["busy"],
            },
            /** The command is refused: its caller hears why, and nothing is written. */
            refusing: {
              always: ({ context }) => restored(context),
              entry: ({ actions, context, input, self }, enq) => {
                enq(actions.refuse, {
                  job: jobOf(context),
                  refusal: input.refusal,
                  self,
                });
              },
            },
            /**
             * What an attach left unfinished, decided by the seal's review: asked again to stamp the seal for this ship
             * unless it names a ship already, ordered after any stamp still on its way. A seal that names this ship
             * joins the chain; one that names another, or is gone, stops a ship still going. Undecided (the review did
             * not answer, and its record names no ship yet), nothing is written and the attach stays pending: the watch
             * reconciles again, so a stamp that lands late still joins the chain.
             */
            repairing: {
              always: ({ context }) => giveWay(context),
              invoke: {
                input: ({ context, input }) => ({
                  job: jobOf(context),
                  seal: input.seal,
                  sessionID: context.sessionID,
                  ship: context.owned ? context.ship?.id : undefined,
                  why: input.why,
                }),
                onDone: ({ context, event }) => {
                  const { input, value } = event.output;

                  if (Option.isNone(value)) {
                    return restored({ ...context, attachPending: true });
                  }

                  const { failure, write } = relinked(
                    context.owned ? context.ship : undefined,
                    input.seal,
                    value.value,
                    input.why
                  );

                  return {
                    context: { ...context, attachPending: false },
                    input: { failure, write },
                    target: "linking",
                  } as const;
                },
                onError: ({ context }) => aborted(context),
                src: "repaired",
              },
              tags: ["busy"],
            },
            /**
             * The ship waits for its next job here; each job reads the stored ship first. The inbox is taken up in order:
             * a session's deletion before anything (the rest of the inbox, and every render's verdict, are answered as
             * moot), then the verdicts renders left, then each queued job, then a reconciliation that is due.
             */
            resting: {
              always: ({ actions, context, self }, enq) => {
                // Being stopped: nothing more is taken up here; the inbox goes to the ship's next writer.
                if (context.yielding) {
                  return { target: "#ship.yielded" };
                }

                const deletion = context.inbox.find((job) =>
                  isDeletedTrigger(job.trigger)
                );

                if (deletion) {
                  for (const job of context.inbox) {
                    if (job !== deletion) {
                      enq(actions.supersede, { job, self });
                    }
                  }

                  for (const { requestId } of context.rulings) {
                    if (requestId) {
                      enq(actions.unrendered, { requestId, self });
                    }
                  }

                  return {
                    context: {
                      ...context,
                      inbox: [],
                      job: deletion,
                      kinds: {},
                      rulings: [],
                    },
                    target: "dropping",
                  };
                }

                const [ruling, ...rulings] = context.rulings;

                // A render's verdict first: it is about the plan the ship runs now, and its model request waits.
                if (ruling) {
                  return {
                    context: { ...context, job: ruling, rulings },
                    target: "loading",
                  };
                }

                const [next, ...inbox] = context.inbox;

                if (next) {
                  return {
                    context: { ...context, inbox, job: next },
                    target: "loading",
                  };
                }

                return context.due.reconcile
                  ? {
                      context: {
                        ...context,
                        due: { reconcile: false },
                        job: JobSchema.make({
                          inquired: false,
                          kind: "internal",
                          label: `could not recover ship in ${context.sessionID}`,
                          trigger: ReconcileTrigger.make({}),
                        }),
                      },
                      target: "loading",
                    }
                  : undefined;
              },
              initial: "absent",
              states: {
                absent: {},
                complete: {},
                /** Waiting for its queued input to be delivered, or active while its turn runs or its subagents finish. */
                driving: {
                  initial: "active",
                  states: {
                    active: {
                      initial: "executing",
                      states: {
                        /** Its own input was delivered (or is about to be submitted), and its turn runs. */
                        executing: {},
                        /** Its turn was used up; background subagents it waits on still owe their notices. */
                        parkedForChildren: {},
                        /** An awaited subagent's notice was delivered; the turn it woke settles next. */
                        wokenByNotice: {},
                      },
                    },
                    waiting: {},
                  },
                },
                paused: {
                  initial: "clear",
                  states: {
                    /** Nothing of the ship's is queued: resume or stop it. */
                    clear: {},
                    /** Its input may still be queued: never resent, and cancelled or forgotten before anything else. */
                    pending: {},
                  },
                },
              },
            },
            /** The ship as stored: the resting state it maps to. */
            restore: {
              choice: ({ context }) => ({ target: restingFor(context.ship) }),
              type: "choice",
            },
            /** The intent is stored, the input sent, then its admission stored, all by the submit effect. */
            submitting: {
              invoke: {
                input: ({ context, input }) => ({
                  ...input,
                  job: jobOf(context),
                  sessionID: context.sessionID,
                }),
                onDone: ({ context, event }) =>
                  rested({ ...context, sending: false }, event.output),
                onError: ({ context }) => aborted(context),
                src: "submitted",
              },
              tags: ["busy"],
            },
          },
        },
        watch: {
          initial: "armed",
          states: {
            armed: {
              after: {
                watch: ({ context }) => ({
                  context: {
                    ...context,
                    due: {
                      reconcile:
                        context.due.reconcile ||
                        context.attachPending ||
                        (context.owned &&
                          context.ship !== undefined &&
                          isRunning(context.ship)),
                    },
                  },
                  reenter: true,
                  target: "armed",
                }),
              },
            },
          },
        },
      },
      type: "parallel",
    },
    /** Handed over to another activation, which rehydrates the ship from storage. */
    yielded: { type: "final" },
  },
});
