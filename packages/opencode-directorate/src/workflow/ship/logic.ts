// The Ship actor's effects: each registered as Effect actor logic over the `ShipDesk`, the activation's capabilities a
// ship works with (the host's records, plugin storage, the seal it reviews, and the reply channels its callers wait on).
// Evidence probes only read. Every write goes through the desk's per-session write lock and is answered from the effect
// that made it, in one uninterruptible region: a transition adopts only what such an effect wrote (Invariant W).
import type { CommandInvocation } from "@opencode/plugin/effect/command";
import { SessionMessage } from "@opencode/schema/session-message";
import { createEffectLogic } from "@xstate/effect";
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Function,
  Layer,
  Option,
  Record,
  Result,
  Schema,
} from "effect";
import type { Duration } from "effect";
import { SecureRandom } from "effect/crypto";
import type { Digest } from "effect/crypto";

import { orWarn } from "../../platform/error.ts";
import { MessageIdSchema, SessionIdSchema } from "../../platform/host-id.ts";
import type { MessageId, SessionId } from "../../platform/host-id.ts";
import {
  activity,
  Git,
  HOOK_DEADLINE,
  Host,
  idleAt,
  isIdle,
  isInterrupted,
  isRunning as isExecuting,
  isSynthetic,
  locationKey,
  Mailroom,
  ProcessIdentity,
  processLock,
  RequestIdSchema,
} from "../../platform/platform.ts";
import type { RequestId, Worktree } from "../../platform/platform.ts";
import { Records } from "../../records/records.ts";
import type { Seal } from "../../seal/record.ts";
import { SealIdSchema } from "../../seal/seal-id.ts";
import { currentFingerprint, FreshnessUnchecked } from "../../seal/seal.ts";
import { reviewRequest, ReviewScopeSchema } from "../review/request.ts";
import { interruptedReview, shipStamp } from "../review/review.ts";
import { ShipIdSchema } from "../review/ship-link.ts";
import type { ShipId } from "../review/ship-link.ts";
import {
  assertAgent,
  describe,
  isStatus,
  ShipCommandRefused,
  ShipCommandSchema,
  ShipElsewhere,
  ShipStatus,
} from "./command.ts";
import {
  checkpointHidesPlan,
  checkpointID,
  gone,
  held,
  HoldSchema,
  messageKind,
  noticed,
  proven,
  shipMark,
  superseded,
} from "./evidence.ts";
import {
  admission,
  EntrySchema,
  InboxKindSchema,
  refusedWith,
  relocated,
  SettledSchema,
  Traced,
  Unproven,
  Untraced,
  unsentWith,
  withRendered,
} from "./handoff.ts";
import {
  completed,
  isActive,
  isRunning,
  observed as observedChain,
  paused,
  PlanSchema,
  planRendered,
  proceeding,
  ReviewStep,
  rewound,
  ShipState,
  started,
  stopped,
} from "./state.ts";
import type { Plan } from "./state.ts";
import { decideShip, ShipDecisionSchema, shipKickoff } from "./step.ts";
import { shipStorage } from "./storage.ts";

const Ship = Schema.toType(ShipState);
const MessageID = Schema.toType(MessageIdSchema);
const SessionID = Schema.toType(SessionIdSchema);

const isProceed = ShipDecisionSchema.isAnyOf(["Proceed"]);

export const causeMessage = (cause: Cause.Cause<unknown>) =>
  Cause.prettyErrors(cause)[0]?.message ?? Cause.pretty(cause);

/** How long an automatic continuation's admission may take before Ship treats it as uncertain and moves on. */
const ADMISSION_CAP = "20 seconds";

/** How long a plugin-storage step may keep a ship's job waiting before its outcome counts as unknown. */
export const STORAGE_DEADLINE = "10 seconds";

/** How long an attach waits for the review to stamp its seal before it reads the review's record instead. */
export const STAMP_DEADLINE = "30 seconds";

/** OpenCode did not answer an automatic admission within the cap: the input may be queued. */
export class AdmissionTimedOut extends Schema.TaggedError<
  AdmissionTimedOut,
  { readonly brand: unique symbol }
>()("AdmissionTimedOut", { message: Schema.String }) {}

/** The activation closed while a manual prompt waited on OpenCode: the input may be queued. */
export class AdmissionAbandoned extends Schema.TaggedError<
  AdmissionAbandoned,
  { readonly brand: unique symbol }
>()("AdmissionAbandoned", { message: Schema.String }) {}

/** The command's prompt is no longer kept: nothing was sent. */
export class PromptGone extends Schema.TaggedError<
  PromptGone,
  { readonly brand: unique symbol }
>()("PromptGone", { message: Schema.String }) {}

/** Plugin storage did not answer in time: the step may still land, so it is never assumed and the next job reads again. */
export class StorageUnanswered extends Schema.TaggedError<
  StorageUnanswered,
  { readonly brand: unique symbol }
>()("StorageUnanswered", { message: Schema.String }) {}

/** The review did not answer the stamp in time: whether it stamped is read from its record. */
export class StampUnanswered extends Schema.TaggedError<
  StampUnanswered,
  { readonly brand: unique symbol }
>()("StampUnanswered", { message: Schema.String }) {}

/** The review sealed for the ship did not join its chain: the ship stopped, and why. */
export class ReviewUnlinked extends Schema.TaggedError<
  ReviewUnlinked,
  { readonly brand: unique symbol }
>()("ReviewUnlinked", { message: Schema.String }) {}

/** The failures after which OpenCode may still hold the input queued: a wait that stopped before OpenCode answered. */
const isUncertainAdmission = Schema.is(
  Schema.Union([AdmissionTimedOut, AdmissionAbandoned])
);

/**
 * Whether a failed admission may have left the input queued, from its typed failure: a refusal OpenCode typed precedes
 * its enqueue, and a prompt that was gone was never sent, but a wait the cap or a reload stopped may not have. A defect
 * or an interruption carries no answer from OpenCode at all, so it counts as uncertain too.
 */
const uncertainAdmission = (cause: Cause.Cause<unknown>) =>
  Cause.hasInterrupts(cause) ||
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => true,
    onSome: isUncertainAdmission,
  });

/** Why a session's deletion ends a command still queued or in flight. */
const SESSION_DELETED = "The session was deleted, and its ship with it.";

const MARKER =
  "Directorate Ship continuation marker. It does not request any action on its own.";

// ---------- jobs ----------
/**
 * Who waits for a job's answer: a command's caller, a new seal's Liaison (`event`, within a tool's deadline), a host
 * hook or the event tap (`hook`, within a hook's deadline), a model request whose render left the job a verdict to
 * write (answered with no replacement once it is written), or no one (the ship's own timer, a gap, a repair).
 */
const JobKindSchema = Schema.Literals([
  "command",
  "event",
  "hook",
  "render",
  "internal",
]);

const isCommandJob = Schema.is(JobKindSchema.pick(["command"]));

const isEventJob = Schema.is(JobKindSchema.pick(["event"]));

export const isHookJob = Schema.is(JobKindSchema.pick(["hook"]));

const isRenderJob = Schema.is(JobKindSchema.pick(["render"]));

/** What each trigger carries, as its event spells it. */
export const TriggerFields = {
  command: {
    attachments: Schema.Boolean,
    command: Schema.toType(ShipCommandSchema),
  },
  enqueued: { id: MessageID, kind: InboxKindSchema },
  idle: { seen: Schema.Record(SessionID, Schema.Finite) },
  reconcile: { failed: Schema.optional(Schema.String) },
  sealed: {
    recheckOf: Schema.optional(SealIdSchema),
    scope: Schema.optional(ReviewScopeSchema),
    seal: SealIdSchema,
    ship: Schema.optional(ShipIdSchema),
  },
  settled: SettledSchema.fields,
  terminal: {
    at: Schema.Finite,
    reason: Schema.optional(Schema.String),
  },
};

/** `/directorate-ship` with `command`; `attachments` says whether its prompt carries any. */
export class CommandTrigger extends Schema.TaggedClass<
  CommandTrigger,
  { readonly brand: unique symbol }
>()("Command", TriggerFields.command) {}

/** A new seal `seal` its Liaison sealed for the ship: a kickoff's (with `ship` and its `scope`), or a re-check of `recheckOf`. */
export class SealedTrigger extends Schema.TaggedClass<
  SealedTrigger,
  { readonly brand: unique symbol }
>()("Sealed", TriggerFields.sealed) {}

/** An inbox item of the session settled. */
export class SettledTrigger extends Schema.TaggedClass<
  SettledTrigger,
  { readonly brand: unique symbol }
>()("Settled", TriggerFields.settled) {}

/** An inbox item `id` of kind `kind` was queued for the session. */
export class EnqueuedTrigger extends Schema.TaggedClass<
  EnqueuedTrigger,
  { readonly brand: unique symbol }
>()("Enqueued", TriggerFields.enqueued) {}

/** The session's execution ended at `at`, failing for `reason` unless it succeeded. */
export class TerminalTrigger extends Schema.TaggedClass<
  TerminalTrigger,
  { readonly brand: unique symbol }
>()("Terminal", TriggerFields.terminal) {}

/** The session moved to another OpenCode location. */
export class MovedTrigger extends Schema.TaggedClass<
  MovedTrigger,
  { readonly brand: unique symbol }
>()("Moved", {}) {}

/** The session was deleted: the ship's record goes, ahead of anything else queued. */
export class DeletedTrigger extends Schema.TaggedClass<
  DeletedTrigger,
  { readonly brand: unique symbol }
>()("Deleted", {}) {}

/** The idle hook saw background subagents `seen` running, each with when. */
export class IdleTrigger extends Schema.TaggedClass<
  IdleTrigger,
  { readonly brand: unique symbol }
>()("Idle", TriggerFields.idle) {}

/** A render found the plan's marker superseded or without provenance: the ship stops for `reason`. */
export class PauseVerdict extends Schema.TaggedClass<
  PauseVerdict,
  { readonly brand: unique symbol }
>()("Pause", { reason: Schema.String }) {}

/** A render found a checkpoint hides the plan's promoted marker: the ship stops, its input no longer queued. */
export class UnqueueVerdict extends Schema.TaggedClass<
  UnqueueVerdict,
  { readonly brand: unique symbol }
>()("Unqueue", { reason: Schema.String }) {}

/** A render found a prior boot's plan, never rendered, is no longer the step the seal and tree call for: it is dropped. */
export class UnplanVerdict extends Schema.TaggedClass<
  UnplanVerdict,
  { readonly brand: unique symbol }
>()("Unplan", {}) {}

/** What a render found the plan needs besides its render, which `progress` writes, never the render itself. */
export const VerdictSchema = Schema.Union([
  PauseVerdict,
  UnqueueVerdict,
  UnplanVerdict,
]).pipe(Schema.toTaggedUnion("_tag"));

export type Verdict = typeof VerdictSchema.Type;

/** A render's `verdict` on plan `plan`, for `progress` to write onto the ship as stored, if it still has that plan. */
export class RenderedTrigger extends Schema.TaggedClass<
  RenderedTrigger,
  { readonly brand: unique symbol }
>()("Rendered", { plan: MessageID, verdict: VerdictSchema }) {}

/** Reconcile from the host's record what a missed callback or a prior instance left; `failed` is how the host said a turn ended. */
export class ReconcileTrigger extends Schema.TaggedClass<
  ReconcileTrigger,
  { readonly brand: unique symbol }
>()("Reconcile", TriggerFields.reconcile) {}

export const TriggerSchema = Schema.Union([
  CommandTrigger,
  SealedTrigger,
  SettledTrigger,
  EnqueuedTrigger,
  TerminalTrigger,
  MovedTrigger,
  DeletedTrigger,
  IdleTrigger,
  ReconcileTrigger,
  RenderedTrigger,
]).pipe(Schema.toTaggedUnion("_tag"));

/** One unit of the ship's work: what started it, who waits for its answer, and what a failure logs. */
export const JobSchema = Schema.Struct({
  /** A command's inquiry into its queued input is done: the command itself runs next. */
  inquired: Schema.Boolean,
  kind: JobKindSchema,
  label: Schema.String,
  requestId: Schema.optional(RequestIdSchema),
  trigger: TriggerSchema,
});

export type Job = typeof JobSchema.Type;

export const isCommandTrigger = TriggerSchema.isAnyOf(["Command"]);

export const isDeletedTrigger = TriggerSchema.isAnyOf(["Deleted"]);

/** What a render answers: the request message `id` shows `text` in place of the plan's marker. */
export const RenderReplySchema = Schema.Struct({
  id: MessageID,
  text: Schema.String,
});

export type RenderReply = typeof RenderReplySchema.Type;

/** The refusals a command answers with instead of acting. */
export const RefusalSchema = Schema.Union([
  ShipStatus,
  ShipElsewhere,
  ShipCommandRefused,
]);

// ---------- what the decide step settles on ----------
/** Store `ship`; a manual command then answers with `status` instead of a continuation. */
export class WriteDecision extends Schema.TaggedClass<
  WriteDecision,
  { readonly brand: unique symbol }
>()("Write", { ship: Ship, status: Schema.optional(Schema.String) }) {}

/** Submit the next input `text` as `id`: store `intent`, send, then store `submitted`. */
export class SubmitDecision extends Schema.TaggedClass<
  SubmitDecision,
  { readonly brand: unique symbol }
>()("Submit", {
  id: MessageID,
  intent: Ship,
  manual: Schema.Boolean,
  submitted: Ship,
  text: Schema.String,
}) {}

/** Deciding died: an active ship stops for `message` rather than leave a consumed turn without a next step. */
export class FaultDecision extends Schema.TaggedClass<
  FaultDecision,
  { readonly brand: unique symbol }
>()("Fault", { message: Schema.String }) {}

/** Nothing to do: the job is answered. */
export class NoDecision extends Schema.TaggedClass<
  NoDecision,
  { readonly brand: unique symbol }
>()("None", {}) {}

export const DecisionSchema = Schema.Union([
  WriteDecision,
  SubmitDecision,
  FaultDecision,
  NoDecision,
]).pipe(Schema.toTaggedUnion("_tag"));

/** Decide from `from`, the ship whose turn is used up; `manual` for a resume, whose defects are its own. */
export class AdvanceMode extends Schema.TaggedClass<
  AdvanceMode,
  { readonly brand: unique symbol }
>()("Advance", {
  from: Ship,
  manual: Schema.Boolean,
  pausesOnDefect: Schema.Boolean,
}) {}

/** Start a new ship for `request`, from the command whose prompt has `attachments`. */
export class StartMode extends Schema.TaggedClass<
  StartMode,
  { readonly brand: unique symbol }
>()("Start", { attachments: Schema.Boolean, request: Schema.String }) {}

const ModeSchema = Schema.Union([AdvanceMode, StartMode]).pipe(
  Schema.toTaggedUnion("_tag")
);

/**
 * Waits for `fiber`, a step running to its end on its own, at most `deadline`, failing with `late()` then: the deadline
 * stops the wait, never the step. (The timeout races the join on fibers of its own, which stay interruptible even when
 * the wait runs in an uninterruptible region.)
 */
const awaitAtMost = <A, E, L>(
  fiber: Fiber.Fiber<A, E>,
  deadline: Duration.Input,
  late: () => L
) =>
  Fiber.join(fiber).pipe(
    Effect.timeoutOrElse({
      duration: deadline,
      orElse: () => Effect.fail(late()),
    })
  );

// ---------- the desk ----------
/** The activation's capabilities a ship works with, built once per activation and shared by its Ship actors. */
export const makeDesk = Effect.fn("Ship.desk")(function* makeDesk() {
  const host = yield* Host;
  const git = yield* Git;
  const store = yield* Records;
  const mailroom = yield* Mailroom;
  const stampShip = yield* shipStamp;
  const services = yield* Effect.context<Git | Worktree | Digest.Digest>();
  const random = yield* SecureRandom.SecureRandom;
  const uuid = random.uuidV4();
  const boot = yield* uuid;
  const { pid } = yield* ProcessIdentity;
  /**
   * Each session's write permit, shared by every activation in the process: progress's writes, the render's, and the
   * record's removal take turns on it, so a write that re-checks the stored record under it never lands after a
   * removal, even one an activation handing the ship over is still finishing.
   */
  const locks = yield* processLock("ship");

  const storage = shipStorage(host);
  const { location } = storage;

  const replies = {
    commands: yield* mailroom.channel<true, unknown>(),
    events: yield* mailroom.channel<true, never>(),
    hooks: yield* mailroom.channel<true, never>(HOOK_DEADLINE),
    renders: yield* mailroom.channel<Option.Option<RenderReply>, never>(
      HOOK_DEADLINE
    ),
  };

  /**
   * Done once the activation starts to close: a manual prompt still waiting on the host stops waiting then, and its
   * outcome is an input that may be queued (written, like its intent, uninterruptibly), so a reload never waits on a
   * wedged host.
   */
  const closing = yield* Deferred.make<true>();

  yield* mailroom.beforeClose(
    Deferred.succeed(closing, true).pipe(Effect.asVoid)
  );

  /** Each command's invocation, by its request, while it runs: the prompt a manual submission sends. */
  const invocations = new Map<RequestId, CommandInvocation>();

  /** Orders writes: each one's number is higher than every write before it, so a transition adopts only the newest. */
  let written = 0;

  /** Answers `job` with `exit`: a command's caller hears it; an event's failure is logged, as the old callbacks did. */
  const finish = (job: Job, exit: Exit.Exit<unknown, unknown>) =>
    Effect.suspend(() => {
      const { requestId } = job;

      // An interrupted job is the stopping actor's: the Mailroom tells its caller the writer stopped.
      if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)) {
        return Effect.void;
      }

      if (isCommandJob(job.kind)) {
        return requestId
          ? replies.commands.reply(
              requestId,
              Exit.isSuccess(exit)
                ? Exit.succeed(true)
                : Exit.failCause(exit.cause)
            )
          : Effect.void;
      }

      const logged = Exit.isFailure(exit)
        ? Effect.logWarning(
            `[directorate] ${job.label}: ${Cause.pretty(exit.cause)}`
          )
        : Effect.void;

      const channel = isHookJob(job.kind) ? replies.hooks : replies.events;

      // A render's verdict is written: the model request goes on with the plan's marker left inert.
      if (requestId && isRenderJob(job.kind)) {
        return logged.pipe(
          Effect.andThen(
            replies.renders.reply(requestId, Exit.succeed(Option.none()))
          )
        );
      }

      return logged.pipe(
        Effect.andThen(
          requestId && (isEventJob(job.kind) || isHookJob(job.kind))
            ? channel.reply(requestId, Exit.succeed(true))
            : Effect.void
        )
      );
    }).pipe(Effect.asVoid);

  /** Runs `effect` for `job`: on failure the job is answered with it and ends (none); interruption propagates. */
  const settled = <A, E>(job: Job, effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.asSome,
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) =>
          finish(job, Exit.failCause(cause)).pipe(Effect.as(Option.none<A>()))
      )
    );

  /** Each session's plugin-storage steps still running: each is done once its step has ended, however it ended. */
  const steps = new Map<SessionId, Set<Deferred.Deferred<true>>>();

  /**
   * Runs plugin-storage `step` under the session's write permit, on a fiber of the activation's own (Mailroom `detach`),
   * waiting at most `STORAGE_DEADLINE` for it. A step OpenCode holds longer still runs to its end and keeps the permit
   * until then, so no later write of the session lands before it; its caller fails with `StorageUnanswered` and assumes
   * nothing (the next job reads the record again). A reload stops the wait, never the step. The step is tracked as the
   * session's until it ends: the ship's actor, stopping, joins it (`landed`), so its claim, and with it the server lease,
   * goes only once every write it started has landed.
   */
  const guarded = <A, E>(sessionID: SessionId, step: Effect.Effect<A, E>) =>
    Effect.gen(function* guarding() {
      const ended = yield* Deferred.make<true>();

      const running =
        steps.get(sessionID) ?? new Set<Deferred.Deferred<true>>();

      running.add(ended);
      steps.set(sessionID, running);

      const fiber = yield* mailroom.detach(
        locks.withPermit(sessionID, step).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              running.delete(ended);

              if (running.size === 0 && steps.get(sessionID) === running) {
                steps.delete(sessionID);
              }

              return Deferred.succeed(ended, true);
            })
          )
        )
      );

      return yield* awaitAtMost(
        fiber,
        STORAGE_DEADLINE,
        () =>
          new StorageUnanswered({
            message: `OpenCode's plugin storage did not answer within ${STORAGE_DEADLINE}.`,
          })
      );
    }).pipe(Effect.uninterruptible);

  /**
   * Holds an automatic admission to `ADMISSION_CAP`, on a fiber of the activation's own: a wedged host leaves it
   * uncertain instead of blocking a reload. It writes nothing, so it does not hold the ship's claim: an admission that
   * lands late is the host's, which a later reconciliation confirms from its history and never resends.
   */
  const capped = <A, E>(send: Effect.Effect<A, E>) =>
    mailroom.detach(send).pipe(
      Effect.flatMap((fiber) =>
        awaitAtMost(
          fiber,
          ADMISSION_CAP,
          () =>
            new AdmissionTimedOut({
              message: `OpenCode did not answer the admission within ${ADMISSION_CAP}.`,
            })
        )
      )
    );

  /** Resolves once every plugin-storage step of `sessionID` that is running now has ended. */
  const landed = (sessionID: SessionId) =>
    Effect.suspend(() =>
      Effect.forEach([...(steps.get(sessionID) ?? [])], Deferred.await, {
        discard: true,
      })
    );

  /** Stores `next`, keeping a render the stored record already has; what was written. Run under the write permit. */
  const writeShip = Effect.fnUntraced(function* writeShip(
    sessionID: SessionId,
    next: ShipState
  ) {
    const ship = withRendered(next, yield* storage.peek(sessionID));
    yield* storage.write(sessionID, ship);
    written += 1;

    return { owned: storage.owns(ship), ship, version: written };
  });

  /** Writes `next` under the session's write permit, keeping a render the stored record already has; what was written. */
  const commit = (sessionID: SessionId, next: ShipState) =>
    guarded(sessionID, writeShip(sessionID, next));

  const history = (sessionID: SessionId) =>
    host.session.context({ sessionID }).pipe(Effect.orElseSucceed(() => []));

  const records = (sessionID: SessionId) => host.session.context({ sessionID });

  const checkWorktree = Effect.fnUntraced(function* checkWorktree(
    sessionID: SessionId,
    seal: Seal
  ) {
    const parent = yield* host.session.get({ sessionID });
    yield* assertAgent(parent.agent);

    if ((yield* git.root(parent.location.directory)) !== seal.repo) {
      return yield* new ShipElsewhere({
        message: `Seal ${seal.id} is for a different Git worktree than this session.`,
      });
    }
  });

  const observeChain = Effect.fn("Ship.observeChain")(function* observeChain(
    sessionID: SessionId,
    state: ShipState
  ) {
    const tip = state.chain.at(-1);

    const seal = tip ? yield* store.load(tip) : undefined;

    if (seal) {
      yield* checkWorktree(sessionID, seal);
    }

    return { chain: state.chain, seal };
  });

  const observeReview = Effect.fn("Ship.observeReview")(function* observeReview(
    seal: Seal
  ) {
    const ledger = yield* store.loadLedger(seal.id, { required: true });
    const { fingerprint, unfetched } = yield* currentFingerprint(seal);

    if (unfetched) {
      return yield* new FreshnessUnchecked({ message: unfetched });
    }

    return { fingerprint, ledger };
  }, Effect.provideContext(services));

  /** The next step for this state, from the seal and the tree as they are now. */
  const decide = Effect.fnUntraced(function* decide(
    sessionID: SessionId,
    state: ShipState,
    manual = false
  ) {
    const observation = yield* observeChain(sessionID, state).pipe(
      Effect.map(({ chain, seal }) => ({ chain, error: undefined, seal })),
      Effect.catch((error) =>
        Effect.succeed({
          chain: state.chain,
          error: causeMessage(Cause.fail(error)),
          seal: undefined,
        })
      )
    );

    const { chain, seal } = observation;

    const current = observedChain(state, chain, manual);

    const review = seal?.reportedAt
      ? yield* observeReview(seal).pipe(
          Effect.catch((error) =>
            Effect.succeed({ error: causeMessage(Cause.fail(error)) })
          )
        )
      : {};

    const decision = decideShip(current, {
      error: observation.error,
      ...review,
      reviews: chain.length,
      seal,
    });

    return { current, decision };
  });

  /** Whether the step this plan was made for is still the step the seal and tree call for. */
  const stillPlanned = Effect.fnUntraced(function* stillPlanned(
    sessionID: SessionId,
    state: ShipState,
    plan: Plan
  ) {
    const { decision } = yield* decide(sessionID, rewound(state));

    return isProceed(decision) && decision.text === plan.text;
  });

  /** What the next step still waits on: an awaited subagent's notice, or the unreported review's Liaison. */
  const blocker = Effect.fnUntraced(function* blocker(
    state: ShipState,
    after: readonly SessionMessage.Info[]
  ) {
    const awaiting = state.awaiting ?? {};
    const tip = state.chain.at(-1);

    // A pruned or damaged seal is the next decision's error to report.
    const seal = tip
      ? yield* store
          .load(tip)
          .pipe(Effect.orElseSucceed(Function.constUndefined))
      : undefined;

    const owner = seal && !seal.reportedAt ? seal.ownerSession : undefined;

    if (owner && seal?.halted) {
      return HoldSchema.make("interrupted");
    }

    const notified = new Set(
      after.map((message) => noticed(message, awaiting))
    );

    const now = yield* Clock.currentTimeMillis;

    for (const child of new Set([
      ...Record.keys(awaiting),
      ...(owner ? [owner] : []),
    ])) {
      const unnoticed = child in awaiting && !notified.has(child);

      const info = yield* host.session
        .get({ sessionID: child })
        .pipe(Effect.option);

      if (Option.isNone(info)) {
        const blocked = gone(child === owner, unnoticed);

        if (blocked) {
          return blocked;
        }

        continue;
      }

      const act = yield* activity(host, info.value);
      const blocked = held(act, now, unnoticed);

      if (
        child === owner &&
        seal &&
        !isExecuting(act.state) &&
        (isInterrupted(act.session.outcome) ||
          interruptedReview(
            seal,
            yield* host.session.context({ sessionID: act.session.id })
          ))
      ) {
        return HoldSchema.make("interrupted");
      }

      if (blocked) {
        return blocked;
      }
    }
  });

  // OpenCode promotes input before assembling each request. Never put actionable instructions in the inbox itself.
  const marker = (sessionID: SessionId, state: ShipState, id: MessageId) =>
    host.session.synthetic({
      description: `Directorate ship: ${state.reason}`,
      id,
      metadata: shipMark(state.id),
      sessionID,
      text: MARKER,
    });

  /** The manual command's prompt, as its invocation carries it. */
  const prompt = (
    sessionID: SessionId,
    state: ShipState,
    id: MessageId,
    text: string,
    requestId: RequestId | undefined
  ) =>
    Effect.suspend(() => {
      const invocation = requestId && invocations.get(requestId);

      return invocation
        ? Effect.raceFirst(
            host.session.prompt({
              ...invocation.prompt,
              delivery: invocation.delivery,
              id,
              metadata: shipMark(state.id),
              sessionID,
              text,
            }),
            Deferred.await(closing).pipe(
              Effect.andThen(
                Effect.fail(
                  new AdmissionAbandoned({
                    message:
                      "The Directorate reloaded before OpenCode answered the admission.",
                  })
                )
              )
            )
          )
        : Effect.fail(
            new PromptGone({ message: "The ship command's prompt is gone." })
          );
    });

  /**
   * Asks the review of `seal` to stamp it for `ship` unless it names a ship already, for at most `STAMP_DEADLINE`: the
   * ship the seal names once the review's door ran the ask, ordered after every stamp asked before it.
   */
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
              message: `The review did not record the ship within ${STAMP_DEADLINE}.`,
            })
          ),
      })
    );

  return {
    /**
     * Records the attach of seal `seal` to ship `ship` first, so a stop at any point after leaves it to repair, then asks
     * the seal's review to stamp it (`stamped`): the ship the seal names. The record is written to its end whatever
     * happens to the caller; the ask is interruptible, and it fails when the review did not answer.
     */
    attach: (
      sessionID: SessionId,
      seal: typeof SealIdSchema.Type,
      ship: typeof ShipIdSchema.Type
    ) =>
      guarded(sessionID, storage.intend(sessionID, seal)).pipe(
        Effect.andThen(stamped(seal, ship))
      ),
    blocker,
    boot,
    capped,
    checkpoint: (sessionID: SessionId, plan: Plan) =>
      history(sessionID).pipe(
        Effect.map((stored) => checkpointHidesPlan(stored, plan))
      ),
    /** An item may have been queued before this instance existed. Inspect its exact ID only for its type, not its outcome. */
    classify: (sessionID: SessionId, id: MessageId) =>
      history(sessionID).pipe(
        Effect.map((messages) => {
          const message = messages.find((entry) => entry.id === id);

          return message && messageKind(message);
        })
      ),
    commit,
    /**
     * Records the render of `base`'s plan if `render`, onto whatever is stored for the same plan (a write by `progress`
     * meanwhile is kept, and a record removed meanwhile stays removed); whether the stored plan is rendered now.
     */
    commitRender: (sessionID: SessionId, base: ShipState, render: boolean) =>
      guarded(
        sessionID,
        Effect.gen(function* rendering() {
          const current = yield* storage.peek(sessionID);
          const { plan } = base;

          const samePlan =
            plan !== undefined &&
            current !== undefined &&
            isRunning(current) &&
            current.plan?.id === plan.id;

          if (!samePlan || !current) {
            return { applied: false };
          }

          if (!render || current.plan?.rendered) {
            return { applied: current.plan?.rendered === true };
          }

          const write = planRendered(current);
          yield* storage.write(sessionID, write);
          written += 1;

          return {
            applied: true,
            committed: {
              owned: write.location === location,
              ship: write,
              version: written,
            },
          };
        })
      ),
    decide,
    /**
     * Removes the ship's record and any attach in flight, under the session's write permit: a render in flight lands
     * first, or not at all.
     */
    drop: (sessionID: SessionId) =>
      guarded(
        sessionID,
        storage.settle(sessionID).pipe(Effect.andThen(storage.drop(sessionID)))
      ),
    finish,
    history,
    /** The host's session record: where the session is now, and whether its turn has settled. */
    hostSession: Effect.fnUntraced(function* hostSession(sessionID: SessionId) {
      const session = yield* host.session.get({ sessionID });
      const elsewhere = locationKey(session.location) !== location;

      const act =
        elsewhere || session.time.archived || session.revert
          ? undefined
          : yield* activity(host, session);

      return {
        idle: act !== undefined && isIdle(act.state),
        relocated: elsewhere,
        settledAt: act && Option.getOrUndefined(idleAt(act)),
      };
    }),
    /** The seal of the session's attach in flight, if one is recorded. */
    intent: storage.intent,
    /** The command's invocation, kept by request while the command runs. */
    invocations,
    landed,
    /** Stores `next`, if there is one, then removes the attach in flight, in one turn of the session's write permit. */
    link: (sessionID: SessionId, next: ShipState | undefined) =>
      guarded(
        sessionID,
        Effect.gen(function* linking() {
          const linked = next ? yield* writeShip(sessionID, next) : undefined;
          yield* storage.settle(sessionID);

          return Option.fromNullishOr(linked);
        })
      ),
    load: storage.load,
    location,
    marker,
    pid,
    prompt,
    records,
    replies,
    /** The session's current location and agent, as a command checks them. */
    session: (sessionID: SessionId) =>
      host.session.get({ sessionID }).pipe(
        Effect.map((session) => ({
          agent: session.agent,
          elsewhere: locationKey(session.location) !== location,
        }))
      ),
    settled,
    /**
     * The ship id the seal of an unfinished attach names, decided by its review: asked again to stamp it for `ship`
     * unless it names a ship already (`stamped`), so a stamp still on its way lands first and is seen. A review that
     * does not answer is read from its record instead: a seal that names a ship says which, and one that is gone is
     * none; a seal that names none yet is undecided (a stamp may still land), which fails StampUnanswered.
     */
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

                return found.ship === undefined
                  ? Effect.fail(
                      new StampUnanswered({ message: causeMessage(cause) })
                    )
                  : Effect.succeedSome<ShipId | undefined>(found.ship);
              })
            )
        )
      ),
    stillPlanned,
    storage,
    /** Answers `job`, which a session's deletion ends: a command hears that the ship is gone, an event that it was taken. */
    supersede: (job: Job) =>
      finish(
        job,
        isCommandJob(job.kind)
          ? Exit.fail(new ShipCommandRefused({ message: SESSION_DELETED }))
          : Exit.succeed(true)
      ),
    uuid,
  };
});

export class ShipDesk extends Context.Service<
  ShipDesk,
  Effect.Success<ReturnType<typeof makeDesk>>
>()("directorate/ShipDesk") {
  /** One desk per activation, shared by its Ship actors. */
  static readonly layer = Layer.effect(ShipDesk, makeDesk());
}

// ---------- the effects ----------
// A probe answers with what it found and the input it was asked with, so the transition that takes its answer reads
// both: `value` is none when the job already ended (its failure answered).
const JobInput = { job: JobSchema, sessionID: SessionID };

const AtFields = {
  at: Schema.Finite,
  failed: Schema.optional(Schema.String),
};

/**
 * The ship as stored now, for the job about to run, and the time it is read at. A command reads its session too, and a
 * reconciliation any attach a stop left unfinished.
 */
export const load = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      desk.settled(
        input.job,
        Effect.gen(function* loading() {
          const loaded = yield* desk.load(input.sessionID);
          const now = yield* Clock.currentTimeMillis;
          const { trigger } = input.job;

          const command = isCommandTrigger(trigger)
            ? trigger.command
            : undefined;

          // Status reads nothing more.
          const asks = command !== undefined && !isStatus(command);

          const session = asks
            ? yield* desk.session(input.sessionID)
            : undefined;

          const attaching = TriggerSchema.isAnyOf(["Reconcile"])(trigger)
            ? Option.getOrUndefined(yield* desk.intent(input.sessionID))
            : undefined;

          return {
            ...loaded,
            attaching,
            now,
            session: session && {
              elsewhere: session.elsewhere,
              fromAgent: Result.isFailure(
                yield* assertAgent(session.agent).pipe(Effect.result)
              ),
            },
          };
        })
      )
    ),
  schemas: { input: Schema.Struct(JobInput) },
});

/** Whether `messages`, the host's history, hold `ship`'s input, and why its plan no longer leads, if it does not. */
const admissionIn = (
  messages: readonly SessionMessage.Info[],
  ship: ShipState
) => ({
  seen: messages.some((message) => message.id === ship.inbox?.id),
  superseded: ship.plan && superseded(messages, ship.id, ship.plan.origin),
});

/** A command checks whether the input it still names as queued, `id`, was delivered unseen. */
export const inquired = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      desk.settled(
        input.job,
        desk.records(input.sessionID).pipe(
          Effect.map((messages) => admissionIn(messages, input.ship).seen),
          // An unreadable history leaves the input as Ship last saw it.
          orWarn("could not check the ship's queued input", false)
        )
      )
    ).pipe(Effect.map((value) => ({ input, value }))),
  schemas: {
    input: Schema.Struct({
      ...JobInput,
      at: Schema.Finite,
      id: MessageID,
      ship: Ship,
    }),
  },
});

/** Whether the history holds the input whose automatic admission a prior write left uncertain. */
export const confirmed = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      desk.settled(
        input.job,
        desk
          .records(input.sessionID)
          .pipe(Effect.map((messages) => admissionIn(messages, input.ship)))
      )
    ).pipe(Effect.map((value) => ({ input, value }))),
  schemas: {
    input: Schema.Struct({ ...JobInput, ...AtFields, ship: Ship }),
  },
});

/** What delivered input `id` is to Ship, read from the host's history. */
export const classified = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      desk.settled(input.job, desk.classify(input.sessionID, input.id))
    ).pipe(Effect.map((value) => ({ input, value }))),
  schemas: {
    input: Schema.Struct({ ...JobInput, ...SettledSchema.fields, ship: Ship }),
  },
});

/** Whether a checkpoint hides the plan whose marker was just delivered. */
export const checkpointed = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      desk.settled(input.job, desk.checkpoint(input.sessionID, input.plan))
    ).pipe(Effect.map((value) => ({ input, value }))),
  schemas: {
    input: Schema.Struct({
      ...JobInput,
      at: Schema.Finite,
      id: MessageID,
      plan: Schema.toType(PlanSchema),
      ship: Ship,
    }),
  },
});

/** The host's session record, before anything a prior instance left, or a callback missed, is trusted. */
export const probed = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      desk.settled(input.job, desk.hostSession(input.sessionID))
    ).pipe(Effect.map((value) => ({ input, value }))),
  schemas: {
    input: Schema.Struct({ ...JobInput, ...AtFields, ship: Ship }),
  },
});

/** What the host's history proves about `ship`'s last input, after storing `write` (then the ship) if there is one. */
const proofOf = (
  job: Job,
  sessionID: SessionId,
  ship: ShipState,
  failed: string | undefined,
  write: ShipState | undefined
) =>
  ShipDesk.use((desk) =>
    desk.settled(
      job,
      Effect.gen(function* proving() {
        const written = write
          ? yield* desk.commit(sessionID, write).pipe(Effect.uninterruptible)
          : undefined;

        const proof = proven(
          written?.ship ?? ship,
          yield* desk.records(sessionID),
          failed
        );

        if (!proof) {
          return { proof: Unproven.make({}), written };
        }

        return {
          proof: Result.isFailure(proof)
            ? Untraced.make({ reason: proof.failure })
            : Traced.make({
                origin: proof.success.origin,
                reason: proof.success.reason,
              }),
          written,
        };
      })
    )
  );

/** The proof for a ship this instance drives, attributed as its live callbacks are. */
export const attribution = createEffectLogic({
  effect: ({ input }) =>
    proofOf(
      input.job,
      input.sessionID,
      input.ship,
      input.failed,
      input.write
    ).pipe(Effect.map((value) => ({ input, value }))),
  schemas: {
    input: Schema.Struct({
      ...JobInput,
      ...AtFields,
      fallback: Schema.optional(Ship),
      ship: Ship,
      terminal: Schema.Boolean,
      write: Schema.optional(Ship),
    }),
  },
});

/** The proof for a ship a prior instance drove, recovered from the host's record. */
export const recovery = createEffectLogic({
  effect: ({ input }) =>
    proofOf(
      input.job,
      input.sessionID,
      input.ship,
      input.failed,
      input.write
    ).pipe(Effect.map((value) => ({ input, value }))),
  schemas: {
    input: Schema.Struct({
      ...JobInput,
      failed: Schema.optional(Schema.String),
      ship: Ship,
      write: Schema.optional(Ship),
    }),
  },
});

/** Whether a subagent the next step depends on, among the messages since input `origin`, holds it back. */
export const blocked = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      desk.settled(
        input.job,
        Effect.gen(function* blocking() {
          const messages = yield* desk.records(input.sessionID);

          const after = messages.slice(
            messages.findIndex((message) => message.id === input.origin) + 1
          );

          return yield* desk.blocker(input.ship, after);
        })
      )
    ).pipe(Effect.map((value) => ({ input, value }))),
  schemas: {
    input: Schema.Struct({
      ...JobInput,
      known: Ship,
      origin: MessageID,
      ship: Ship,
    }),
  },
});

/**
 * The next step, from the seal and the tree as they are now: a new ship's kickoff, or the step after a consumed turn.
 * A session that moved pauses; a defect while advancing a consumed turn pauses an active ship.
 */
export const decided = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) => {
      const { job, mode, sessionID } = input;

      const submit = Effect.fnUntraced(function* submit(
        next: ShipState,
        text: string,
        manual: boolean,
        attachments: boolean
      ) {
        const messages = manual ? [] : yield* desk.history(sessionID);
        const id = SessionMessage.ID.create();

        const admitted = admission(next, {
          attachments,
          checkpoint: checkpointID(messages),
          id,
          manual,
          superseded: superseded(messages, next.id, next.origin),
          text,
        });

        if (!admitted) {
          return NoDecision.make({});
        }

        return "paused" in admitted
          ? WriteDecision.make({ ship: admitted.paused })
          : SubmitDecision.make({ id, manual, text, ...admitted });
      });

      const decision = ModeSchema.match(mode, {
        Advance: ({ from, manual, pausesOnDefect }) => {
          const advance = Effect.gen(function* advance() {
            const session = yield* desk.session(sessionID);

            if (session.elsewhere) {
              return WriteDecision.make({ ship: paused(from, relocated) });
            }

            const { current, decision: step } = yield* desk.decide(
              sessionID,
              from,
              manual
            );

            const next = ShipDecisionSchema.match(step, {
              Conclude: ({ reason }) => completed(current, reason),
              Pause: ({ reason, text }) => stopped(current, reason, text),
              Proceed: ({ reason, step: taken }) =>
                proceeding(current, reason, taken),
            });

            if (isActive(next)) {
              return yield* submit(next, step.text, manual, false);
            }

            return WriteDecision.make({
              ship: next,
              status: manual
                ? `${describe(next)}\nNo continuation was sent.`
                : undefined,
            });
          });

          return pausesOnDefect
            ? advance.pipe(
                Effect.catchCauseIf(Cause.hasDies, (cause) =>
                  Effect.succeed(
                    FaultDecision.make({ message: causeMessage(cause) })
                  )
                )
              )
            : advance;
        },
        Start: ({ attachments, request }) =>
          Effect.gen(function* start() {
            const id = ShipIdSchema.make(yield* desk.uuid);

            const kickoff = shipKickoff(
              yield* reviewRequest(request, "defaults"),
              id
            );

            const created = started({
              boot: desk.boot,
              id,
              location: desk.location,
              pid: desk.pid,
              request,
              startedAt: yield* Clock.currentTimeMillis,
              step: ReviewStep.make({}),
            });

            return yield* submit(created, kickoff, true, attachments);
          }),
      });

      return desk.settled(job, decision).pipe(
        Effect.map((value) => ({
          input,
          value: Option.getOrElse(value, () => NoDecision.make({})),
        }))
      );
    }),
  schemas: {
    input: Schema.Struct({
      ...JobInput,
      base: Schema.optional(Ship),
      mode: ModeSchema,
    }),
  },
});

/**
 * Submits the next input with its exact intent stored first (Invariant W). The intent is written, the input sent (a
 * manual prompt interruptibly; an automatic marker uninterruptibly, capped so a wedged host cannot block a reload),
 * then the post-send state written: submitted; unsent when the intent was not stored (nothing was sent); refused,
 * certain or uncertain as the send's typed failure says (`uncertainAdmission`); or unacknowledged, the submitted state
 * written once more when its first write failed. Every write is bounded (`guarded`). The job is answered in the same
 * uninterruptible region; the transition adopts the last write.
 */
export const submitted = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) => {
      const { id, intent, job, manual, sessionID, text } = input;
      const { submitted: admitted } = input;
      let last: Effect.Success<ReturnType<typeof desk.commit>> | undefined;

      const persist = (ship: ShipState) =>
        desk.commit(sessionID, ship).pipe(
          Effect.tap((written) =>
            Effect.sync(() => {
              last = written;
            })
          )
        );

      /** Stores what a failed stage leaves; a failure to store it is only logged, as the next job reads the record. */
      const leave = (ship: ShipState) =>
        persist(ship).pipe(
          Effect.catchCause((failure) =>
            Effect.logWarning(
              `[directorate] could not persist ship pause after prompt failure: ${Cause.pretty(failure)}`
            )
          )
        );

      const send = manual
        ? desk
            .prompt(sessionID, admitted, id, text, job.requestId)
            .pipe(Effect.asVoid)
        : desk.marker(sessionID, admitted, id).pipe(Effect.asVoid);

      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* submitting() {
          const intended = yield* Effect.exit(persist(intent));

          // An intent not known to be stored is never followed by a send.
          if (Exit.isFailure(intended)) {
            yield* leave(unsentWith(admitted, causeMessage(intended.cause)));

            return intended;
          }

          const sent = yield* Effect.exit(
            manual ? restore(send) : desk.capped(send)
          );

          if (Exit.isFailure(sent)) {
            yield* leave(
              refusedWith(
                admitted,
                causeMessage(sent.cause),
                uncertainAdmission(sent.cause)
              )
            );

            return sent;
          }

          return yield* Effect.exit(
            persist(admitted).pipe(Effect.onError(() => leave(admitted)))
          );
        }).pipe(
          Effect.flatMap((exit) => desk.finish(job, exit)),
          Effect.map(() => Option.fromNullishOr(last))
        )
      );
    }),
  schemas: {
    input: Schema.Struct({
      ...JobInput,
      id: MessageID,
      intent: Ship,
      manual: Schema.Boolean,
      submitted: Ship,
      text: Schema.String,
    }),
  },
});

/**
 * Records the attach of the new seal, then asks its review to stamp it for the ship: `failure` is why the stamp is not
 * known to have landed (the review's record then says), none once it has. Nothing here writes the ship.
 */
export const attached = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      desk.attach(input.sessionID, input.seal, input.write.id).pipe(
        Effect.map((named) =>
          named === input.write.id
            ? Option.none<string>()
            : Option.some("it names another ship.")
        ),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) => Effect.succeedSome(causeMessage(cause))
        )
      )
    ).pipe(
      Effect.map((failure) => ({
        failure: Option.getOrUndefined(failure),
        input,
      }))
    ),
  schemas: {
    input: Schema.Struct({ ...JobInput, seal: SealIdSchema, write: Ship }),
  },
});

/**
 * The ship id the seal of an unfinished attach names, decided by its review (none when the seal is gone). Undecided (the
 * review did not answer, and its record names no ship yet), the job is answered with why and the value is none.
 */
export const repaired = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      desk.settled(input.job, desk.stampOf(input.seal, input.ship))
    ).pipe(Effect.map((value) => ({ input, value }))),
  schemas: {
    input: Schema.Struct({
      ...JobInput,
      seal: SealIdSchema,
      ship: Schema.optional(ShipIdSchema),
      why: Schema.optional(Schema.String),
    }),
  },
});

/**
 * Ends an attach: stores `write` (the chain with its seal, or the ship stopped), removes the attach in flight, and
 * answers the job, with `failure` when the review did not join the ship.
 */
export const linked = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      desk.link(input.sessionID, input.write).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          desk
            .finish(
              input.job,
              Exit.isSuccess(exit) && input.failure !== undefined
                ? Exit.fail(new ReviewUnlinked({ message: input.failure }))
                : exit
            )
            .pipe(
              Effect.as(
                Exit.isSuccess(exit) ? exit.value : Option.none<never>()
              )
            )
        ),
        Effect.uninterruptible
      )
    ),
  schemas: {
    input: Schema.Struct({
      ...JobInput,
      failure: Schema.optional(Schema.String),
      write: Schema.optional(Ship),
    }),
  },
});

/**
 * Stores `write`. With `answer`, the job ends here and is answered: with `status` instead of success when a manual
 * command sent no continuation. A command still checking its queued input goes on, unless the write failed.
 */
export const committed = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      desk.commit(input.sessionID, input.write).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Exit.isFailure(exit) || input.answer
            ? desk
                .finish(
                  input.job,
                  Exit.isSuccess(exit) && input.status !== undefined
                    ? Exit.fail(new ShipStatus({ message: input.status }))
                    : exit
                )
                .pipe(
                  Effect.as(
                    Exit.isSuccess(exit)
                      ? Option.some(exit.value)
                      : Option.none()
                  )
                )
            : Effect.succeedSome(exit.value)
        ),
        Effect.uninterruptible
      )
    ),
  schemas: {
    input: Schema.Struct({
      ...JobInput,
      answer: Schema.Boolean,
      status: Schema.optional(Schema.String),
      write: Ship,
    }),
  },
});

/** Removes the ship's record and answers the job. */
export const dropped = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      desk.drop(input.sessionID).pipe(
        Effect.exit,
        Effect.flatMap((exit) => desk.finish(input.job, exit)),
        Effect.uninterruptible
      )
    ),
  schemas: { input: Schema.Struct(JobInput) },
});

// ---------- the render ----------
const RenderInput = {
  requestId: RequestIdSchema,
  sessionID: SessionID,
};

/** A failed render is logged and answered with no replacement: the marker stays inert. */
const renderSettled = <A, E>(
  requestId: RequestId,
  effect: Effect.Effect<A, E>
) =>
  ShipDesk.use((desk) =>
    effect.pipe(
      Effect.asSome,
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) =>
          Effect.logWarning(
            `[directorate] could not render ship continuation: ${Cause.pretty(cause)}`
          ).pipe(
            Effect.andThen(
              desk.replies.renders.reply(requestId, Exit.succeed(Option.none()))
            ),
            Effect.as(Option.none<A>())
          )
      )
    )
  );

/**
 * The stored ship a render reads, if this location runs it and its plan's marker is its queued or delivered input, and
 * whether the host's history promoted that marker, a checkpoint hides it, or another input leads the plan.
 */
export const promoted = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      renderSettled(
        input.requestId,
        Effect.gen(function* promoting() {
          const { owned, ship } = yield* desk.load(input.sessionID);
          const plan = ship?.plan;

          if (
            !owned ||
            !ship ||
            !isRunning(ship) ||
            !plan ||
            ship.inbox?.id !== plan.id
          ) {
            return;
          }

          const stored = yield* desk.history(input.sessionID);

          return {
            base: ship,
            hidden: checkpointHidesPlan(stored, plan),
            promoted: stored.some(
              (message) => message.id === plan.id && isSynthetic(message)
            ),
            superseded: superseded(stored, ship.id, plan.origin, plan.id),
          };
        })
      )
    ).pipe(Effect.map((value) => ({ input, value }))),
  schemas: {
    input: Schema.Struct({
      ...RenderInput,
      entries: Schema.Array(EntrySchema),
    }),
  },
});

/** Whether the step policy still calls for the plan's text, from the seal and the tree as they are now. */
export const replanned = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) => {
      const { plan } = input.base;

      return renderSettled(
        input.requestId,
        plan
          ? desk.stillPlanned(input.sessionID, input.base, plan)
          : Effect.succeed(false)
      );
    }).pipe(Effect.map((value) => ({ input, value }))),
  schemas: {
    input: Schema.Struct({
      ...RenderInput,
      base: Ship,
      userTurn: Schema.Boolean,
    }),
  },
});

/**
 * Records the plan's render, if it still applies, and answers the render: `text` in place of the marker only when the
 * plan is recorded as rendered.
 */
export const renderCommitted = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      renderSettled(
        input.requestId,
        desk.commitRender(input.sessionID, input.base, input.render)
      ).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeedNone,
            onSome: ({ applied, committed: written }) =>
              desk.replies.renders
                .reply(
                  input.requestId,
                  Exit.succeed(
                    applied && input.text !== undefined && input.base.plan
                      ? Option.some({
                          id: input.base.plan.id,
                          text: input.text,
                        })
                      : Option.none()
                  )
                )
                .pipe(Effect.as(Option.fromNullishOr(written))),
          })
        ),
        Effect.uninterruptible
      )
    ),
  schemas: {
    input: Schema.Struct({
      ...RenderInput,
      base: Ship,
      render: Schema.Boolean,
      text: Schema.optional(Schema.String),
    }),
  },
});
