// The Review bureau: the live Sessions and ActiveSeal, backed by one Review actor per seal behind the activation's
// Mailroom. Every write to a review is a command to its actor, which runs the caller's transition in `transacting` and
// commits before it answers; a new review is captured and committed in its own actor before it opens. The session
// bindings, markers, and host records are Sessions' shared base. ReviewBureau is the rest of the bureau's surface:
// arming the unattended filer, capturing a new review, the Liaison's frozen settings line, and what the Station does with
// this Location's reviews: adopting them at boot and reconciling them after a gap in the host's events.
import {
  createEffectActor,
  createEffectLogic,
  sendAndAwait,
  setupEffect,
  snapshots,
  waitFor,
} from "@xstate/effect";
import {
  Cause,
  Clock,
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Function,
  Layer,
  Option,
  Predicate,
  Queue,
  Ref,
  Result,
  Schema,
  Stream,
} from "effect";
import type { Scope } from "effect";
import type { EventFromLogic, SnapshotFrom, StateValue } from "xstate";

import { isLaunching } from "../../feature/dispatch/lifecycle.ts";
import { fileUnattended, issueDirective } from "../../feature/report/report.ts";
import { orWarn, recover } from "../../platform/error.ts";
import type { CallId, SessionId } from "../../platform/host-id.ts";
import {
  beforeHookDeadline,
  Claims,
  Git,
  Host,
  HOOK_DEADLINE,
  IO_CONCURRENCY,
  Mailroom,
  MailroomClosed,
  RequestIdSchema,
  reviewClaim,
  WriterStopped,
} from "../../platform/platform.ts";
import type {
  Channel,
  MailroomError,
  RequestId,
} from "../../platform/platform.ts";
import {
  ActiveSeal,
  Records,
  sameVersion,
  SealUnavailable,
  StoreVersion,
} from "../../records/records.ts";
import { isRecoveryWake } from "../../seal/door.ts";
import type {
  ProseSchema,
  Quiet,
  Revision,
  ToolCall,
  Writer,
} from "../../seal/door.ts";
import { Seal } from "../../seal/record.ts";
import type { SealId } from "../../seal/seal-id.ts";
import {
  BackgroundWrite,
  ObservedSchema,
  openReview,
  Sessions,
  sessionsBase,
  takesPart,
} from "../../seal/seal.ts";
import type {
  done,
  DoorReview,
  DoorStepError,
  ProtocolHold,
} from "../../seal/seal.ts";
import { reviewMachine } from "./actor.ts";
import { refreshed } from "./lifecycle.ts";
import type { Opened } from "./lifecycle.ts";
import {
  adopted,
  FilingRequestSchema,
  InnerDoor,
  ReviewDesk,
} from "./logic.ts";
import type {
  DoorJob,
  FilingRequest,
  OutcomeSchema,
  RefreshRequest,
} from "./logic.ts";
import { budget, PhaseSchema } from "./window.ts";

const samePhase = Schema.toEquivalence(PhaseSchema);

// ---------- the observer ----------
// The observer: one per observation of a review (`Sessions.observe`, which directorate_wait follows), a small machine
// hosted by `createEffectActor` in the observing stream's scope. It follows the review wherever its committed state is:
// the actor's snapshots while it runs here, the store while a writer in another activation (or this one's, coming up or
// stepping down) holds it, and, once no writer anywhere has held it for a grace period, its actor brought up here to
// serve the read. It never takes the writer from anyone.
//
//   opening ─▶ following.local ⇄ locating ⇄ following.remote
//      │ unheld      ▲    │ unheld          ▲ announced
//      ▼             │    ▼                 │
//   adopting ◀──grace── unheld ─────────────┘
//      │ a reported seal, or a read that failed (every following state)
//      ▼
//    ended
//
// What it follows is sent to the observation's sink on its desk; the stream reads the sink.

/** Where the review's committed state is now: its actor runs here, a writer holds it elsewhere, or none does. */
const WhereSchema = Schema.Literals(["local", "remote", "unheld"]);

const isLocal = Schema.is(WhereSchema.pick(["local"]));

const isRemote = Schema.is(WhereSchema.pick(["remote"]));

/** Where the review is, and its holder's token while one holds it. */
const LocatedSchema = Schema.Struct({
  holder: Schema.UndefinedOr(Schema.String),
  where: WhereSchema,
});

/** How a stretch of following ended: the review moved on (look again), or the observation is over. */
const StretchSchema = Schema.Literals(["moved", "over"]);

const isOver = Schema.is(StretchSchema.pick(["over"]));

/**
 * How long an observer waits, once a review it follows has no writer anywhere, before bringing the review up itself: a
 * claim is free for a moment in every handover, and the activation that asked for it announces as it takes it.
 */
const UNHELD_GRACE = Duration.seconds(1);

/**
 * What an observation's effects reach: where the review is, each way of following it (each sends what it sees to the
 * observation's sink, and ends `over` once it sent a reported seal or failed the sink), and the next change announced.
 */
const observerDesk = (
  locate: Effect.Effect<typeof LocatedSchema.Type>,
  local: Effect.Effect<typeof StretchSchema.Type>,
  remote: (
    holder: string | undefined
  ) => Effect.Effect<typeof StretchSchema.Type>,
  adopt: Effect.Effect<typeof StretchSchema.Type>,
  announced: Effect.Effect<void>,
  end: Effect.Effect<void>
) => ({ adopt, announced, end, local, locate, remote });

class ObserverDesk extends Context.Service<
  ObserverDesk,
  ReturnType<typeof observerDesk>
>()("directorate/ObserverDesk") {}

/** An observation's desk from its parts. */
const observerDeskOf = (...parts: Parameters<typeof observerDesk>) =>
  ObserverDesk.of(observerDesk(...parts));

const locateLogic = createEffectLogic({
  effect: ObserverDesk.use((desk) => desk.locate),
});

const localLogic = createEffectLogic({
  effect: ObserverDesk.use((desk) => desk.local),
});

const remoteLogic = createEffectLogic({
  effect: ({ input }) => ObserverDesk.use((desk) => desk.remote(input.holder)),
  schemas: {
    input: Schema.Struct({ holder: Schema.UndefinedOr(Schema.String) }),
  },
});

const adoptLogic = createEffectLogic({
  effect: ObserverDesk.use((desk) => desk.adopt),
});

const announcedLogic = createEffectLogic({
  effect: ObserverDesk.use((desk) => desk.announced),
});

/** Where a look found the review: following it there, or (`unheld`) the state an unheld review goes to. */
const followed = (
  located: typeof LocatedSchema.Type,
  unheld: "adopting" | "unheld"
) => {
  if (isLocal(located.where)) {
    return { target: "#observer.following.local" } as const;
  }

  return isRemote(located.where)
    ? ({
        context: { holder: located.holder },
        target: "#observer.following.remote",
      } as const)
    : ({ context: { holder: undefined }, target: unheld } as const);
};

/** A stretch of following ended: over, or look again. */
const stretched = (stretch: typeof StretchSchema.Type) =>
  isOver(stretch)
    ? ({ target: "#observer.ended" } as const)
    : ({ target: "#observer.locating" } as const);

export const observerMachine = setupEffect({
  actions: { end: () => ObserverDesk.use((desk) => desk.end) },
  actors: {
    adopt: adoptLogic,
    announced: announcedLogic,
    local: localLogic,
    locate: locateLogic,
    remote: remoteLogic,
  },
  delays: { grace: () => Duration.toMillis(UNHELD_GRACE) },
  schemas: {
    actions: { end: { params: Schema.Struct({}) } },
    context: Schema.Struct({ holder: Schema.UndefinedOr(Schema.String) }),
  },
}).createMachine({
  context: { holder: undefined },
  id: "observer",
  initial: "opening",
  states: {
    // Brought up here to serve the read, the review's actor is followed until it stops.
    adopting: {
      invoke: {
        onDone: ({ event }) => stretched(event.output),
        onError: { target: "ended" },
        src: "adopt",
      },
    },
    // The observation is over: its sink ends, if a reported seal or a failed read has not ended it already.
    ended: {
      entry: ({ actions, self }, enq) => {
        enq(actions.end, { self });
      },
      type: "final",
    },
    following: {
      initial: "local",
      states: {
        // The actor's snapshots while it runs here; it stopped: the review moved on.
        local: {
          invoke: {
            onDone: ({ event }) => stretched(event.output),
            onError: { target: "#observer.ended" },
            src: "local",
          },
        },
        // The store, read again on each change its holder announces and at each budget boundary, until the claim
        // moves or the actor runs here.
        remote: {
          invoke: {
            input: ({ context }) => ({ holder: context.holder }),
            onDone: ({ event }) => stretched(event.output),
            onError: { target: "#observer.ended" },
            src: "remote",
          },
        },
      },
    },
    // Looks again where the review is: a review no one holds now waits out the grace first.
    locating: {
      invoke: {
        onDone: ({ event }) => followed(event.output, "unheld"),
        onError: { target: "ended" },
        src: "locate",
      },
    },
    // The first look: a review no one holds as the observer starts is brought up here at once.
    opening: {
      invoke: {
        onDone: ({ event }) => followed(event.output, "adopting"),
        onError: { target: "ended" },
        src: "locate",
      },
    },
    // No writer anywhere: one that comes up within the grace announces itself (look again); otherwise it is brought up
    // here.
    unheld: {
      after: { grace: { target: "adopting" } },
      invoke: {
        onDone: { target: "locating" },
        onError: { target: "locating" },
        src: "announced",
      },
    },
  },
});

/** A stored seal as an observer last read it, and the store version it was read at. */
const SeenSchema = Schema.Struct({ seal: Seal, version: StoreVersion });

/** The seals of a live review's snapshots: every state but `capturing` holds one. */
const sealsOf = <E>(
  stream: Stream.Stream<SnapshotFrom<typeof reviewMachine>, E>
) =>
  stream.pipe(
    Stream.map((snapshot) => snapshot.context.seal),
    Stream.filter(Predicate.isNotUndefined)
  );

/** The leaf states of a state value, as dotted paths. */
const statePaths = (value: StateValue, prefix = ""): string[] =>
  Predicate.isString(value)
    ? [`${prefix}${value}`]
    : Object.entries(value).flatMap(([key, inner]) =>
        inner === undefined ? [] : statePaths(inner, `${prefix}${key}.`)
      );

/** Whether an actor's snapshot says it still runs (not done, stopped, or failed). */
const isRunning = Schema.is(
  Schema.Struct({ status: Schema.Literal("active") })
);

/** Tells `session`'s Binding, without waiting for it, to remove the session's marker if it still names `sealId`. */
type ClearMarker = (session: SessionId, sealId: SealId) => Effect.Effect<void>;

/** What a command's work hands back: its output for the caller, how it ended, and the seal as it left it. */
const finished = <A>(
  out: A,
  outcome: typeof OutcomeSchema.Type,
  committed?: Effect.Success<
    ReturnType<Effect.Success<typeof sessionsBase>["commit"]>
  >
) => ({ committed, out, outcome });

type Finished<A> = ReturnType<typeof finished<A>>;

/** Runs `effect` until the latch trips: then it stops and hands back none. */
const latched =
  (cancel: Deferred.Deferred<true>) =>
  <X, EX>(effect: Effect.Effect<X, EX>) =>
    Effect.raceFirst(
      Effect.asSome(effect),
      Deferred.await(cancel).pipe(Effect.as(Option.none<X>()))
    );

/** A capture its caller cancelled before it committed: the new review's directory goes, and no one is answered. */
class CaptureCancelled extends Schema.TaggedError<
  CaptureCancelled,
  { readonly brand: unique symbol }
>()("CaptureCancelled", {}) {}

/** `exit`'s success as `f` answers it; its failure as it was. */
const answerOf = <A, E, B, F>(
  exit: Exit.Exit<A, E>,
  f: (a: A) => Exit.Exit<B, F>
): Exit.Exit<B, E | F> =>
  Exit.match(exit, {
    onFailure: (cause): Exit.Exit<B, E | F> => Exit.failCause(cause),
    onSuccess: f,
  });

/** What a filing's ledger read may fail with: the door's `review.ledger`. */
type LedgerError = Effect.Error<DoorReview["ledger"]>;

/** What directorate_report may fail with, besides reaching the review: the door's steps, a gate holding, the filing. */
type ReportError =
  | DoorStepError
  | ProtocolHold
  | Effect.Error<ReturnType<typeof issueDirective<LedgerError>>>;

/** What an unattended filing may fail with, besides reaching the review. */
type AutoReportError =
  | DoorStepError
  | Effect.Error<ReturnType<typeof fileUnattended<LedgerError>>>;

/** What directorate_refresh answers: what to tell the Liaison. */
type RefreshAnswer = Effect.Success<ReturnType<typeof done>>;

/** What directorate_refresh may fail with, besides reaching the review. */
type RefreshError =
  | DoorStepError
  | Effect.Error<ReturnType<typeof refreshed<LedgerError>>>;

/** The bureau, armed as it is built (the live activation's) or left for `arm` (a test's that settles runs itself). */
const make = Effect.fnUntraced(function* bureau(armedOnBuild: boolean) {
  const base = yield* sessionsBase;
  const { store } = base;
  const mailroom = yield* Mailroom;
  const claims = yield* Claims;
  const host = yield* Host;
  const git = yield* Git;

  // Outside a repository there is none to match; any other git failure leaves this Location with its own reviews only.
  const myRepo = yield* Effect.cached(
    Effect.suspend(() =>
      git
        .rootOption(host.location.directory)
        .pipe(
          Effect.map(Option.getOrUndefined),
          orWarn(
            `cannot find the repository of ${host.location.directory}; this instance recovers only its own reviews`
          )
        )
    )
  );

  const built = yield* Clock.currentTimeMillis;
  /**
   * When this activation loaded, once the bureau is armed: only reviews sealed before then may be woken. The activation's
   * bureau (`armedBureauLayer`) is armed as it is built, before any review can come up; one built unarmed (`bureauLayer`,
   * a test's) does no unattended work on its own, neither the deadline filing nor settling a review's runs from the
   * host's record as it comes up, until `arm` hands it the load time.
   */
  const armedAt = yield* Deferred.make<number>();

  /** When this activation loaded: the armed time, or the build's until then. Set only as the bureau is armed. */
  const loaded = yield* Ref.make(built);

  /** Arms the bureau at `at`, once: the first arming's time stands. */
  const arm = (at: number) =>
    Deferred.succeed(armedAt, at).pipe(
      Effect.flatMap((first) => (first ? Ref.set(loaded, at) : Effect.void))
    );

  if (armedOnBuild) {
    yield* arm(built);
  }

  /** Tells a session's Binding to remove its marker if it still names a seal, once the session bindings hand it over. */
  const clearer = yield* Ref.make(Option.none<ClearMarker>());
  /** Door jobs and captures left for a review actor, by request id, until its busy state takes them. */
  const jobs = new Map<RequestId, DoorJob>();
  /** Each door job's or capture's cancellation latch, by request id, while its caller waits. */
  const cancels = new Map<RequestId, Deferred.Deferred<true>>();
  /** New reviews whose actor is to capture them: seal id -> the request its capture is left under. */
  const captures = new Map<SealId, RequestId>();
  /** Reviews an observer brings up, while it does: only to serve a read, so they ask nothing of the host at once. */
  const reading = new Set<SealId>();
  /** Every door command's answer: the job answers its caller itself, then tells the Mailroom it has. */
  const doors = yield* mailroom.channel<true, never>();

  /** The settings line's answers: the line, or none when the review did not serve it. */
  const lines = yield* mailroom.channel<
    Option.Option<string | undefined>,
    never
  >(HOOK_DEADLINE);

  /** directorate_report's answers: the report, or why a gate held or the filing failed. */
  const reports = yield* mailroom.channel<string, ReportError>();

  /** An unattended filing's answers, to the caller that asked for it (a Binding retiring the review). */
  const autoReports = yield* mailroom.channel<undefined, AutoReportError>();

  /** directorate_refresh's answers: what to tell the Liaison, or why the refresh failed. */
  const refreshes = yield* mailroom.channel<RefreshAnswer, RefreshError>();

  /** What the filing and refresh transitions run with: the activation's own services. */
  const services = yield* Effect.context<
    | Effect.Services<ReturnType<typeof issueDirective<LedgerError>>>
    | Effect.Services<ReturnType<typeof refreshed<LedgerError>>>
    | Effect.Services<ReturnType<typeof fileUnattended<LedgerError>>>
  >();

  /** directorate_report's transition, with the services it runs with. */
  const fileLiaison = (review: DoorReview, prose: typeof ProseSchema.Type) =>
    issueDirective(review, prose).pipe(Effect.provideContext(services));

  /** Drops `requestId`'s cancellation latch: its command ended, or its caller stopped waiting. */
  const forgetLatch = (requestId: RequestId | undefined) =>
    Effect.sync(() => {
      if (requestId !== undefined) {
        cancels.delete(requestId);
      }
    });

  /**
   * One command's run in the review's busy state: `work` runs uninterruptibly but for what it runs through `guard`
   * (unless `whole`), which a tripped latch stops before its commit (`guard` then hands back none). Its caller hears
   * `answer` in the same uninterruptible region as the commit, and the actor adopts only what was committed.
   */
  const jobOf = <F extends Finished<unknown>, E>(
    sealId: SealId,
    whole: boolean,
    cancel: Deferred.Deferred<true>,
    answer: (exit: Exit.Exit<F["out"], E>) => Effect.Effect<unknown>,
    work: (
      guard: <X, EX>(
        effect: Effect.Effect<X, EX>
      ) => Effect.Effect<Option.Option<X>, EX>
    ) => Effect.Effect<F, E>
  ): DoorJob =>
    Effect.uninterruptibleMask((restore) =>
      work((effect) =>
        whole ? Effect.asSome(effect) : restore(latched(cancel)(effect))
      )
    ).pipe(
      Effect.exit,
      Effect.flatMap((exit) =>
        answer(exit.pipe(Exit.map(({ out }) => out))).pipe(
          Effect.andThen(
            Exit.match(exit, {
              onFailure: () => adopted(sealId, "refused"),
              onSuccess: (done) =>
                adopted(sealId, done.outcome, done.committed),
            })
          )
        )
      ),
      Effect.uninterruptible,
      Effect.provideService(Records, store)
    );

  /**
   * The door's steps as a command's work: load the seal, apply `writer`'s guards, run `transition` (through `guard`, so
   * a cancel stops it before the commit), then commit what it handed back.
   */
  const doorWork =
    <T extends Revision<unknown>, E>(
      sealId: SealId,
      writer: Writer,
      transition: (review: DoorReview) => Effect.Effect<T, E>
    ) =>
    (
      guard: <X, EX>(
        effect: Effect.Effect<X, EX>
      ) => Effect.Effect<Option.Option<X>, EX>
    ) =>
      Effect.gen(function* transact() {
        const staged = yield* guard(base.stage(sealId, writer, transition));

        if (Option.isNone(staged)) {
          return finished<T["out"] | undefined>(undefined, "cancelled");
        }

        const committed = yield* base.commit(sealId, staged.value);
        const { revision } = staged.value;

        return finished<T["out"] | undefined>(
          revision?.out,
          revision?.report === undefined ? "revised" : "filed",
          committed
        );
      });

  /** A latch nothing trips: the deadline's own filing has no caller to cancel it. */
  const never = yield* Deferred.make<true>();

  /** The latch of `requestId`'s caller; none once its caller stopped waiting (it was cancelled before it ran). */
  const latchOf = (requestId: RequestId | undefined) =>
    requestId === undefined
      ? Option.some(never)
      : Option.fromNullishOr(cancels.get(requestId));

  /** An answer for a command whose work was cancelled before it answered: its caller has stopped waiting. */
  const gone = Exit.failCause(Cause.interrupt());

  /** The review's `filing`: the Liaison's Directive or an unattended one, as the request in hand says. */
  const file = (sealId: SealId, request: FilingRequest | undefined) =>
    Effect.gen(function* filing() {
      const latch = latchOf(request?.requestId);

      // The deadline's own filing waits until the bureau is armed; it stays owed.
      const unarmed =
        request?.requestId === undefined && !(yield* Deferred.isDone(armedAt));

      if (request === undefined || Option.isNone(latch) || unarmed) {
        return yield* adopted(sealId, "cancelled").pipe(
          Effect.provideService(Records, store)
        );
      }

      return yield* FilingRequestSchema.match(request, {
        AutoReport: ({ abandonedBy, reason, requestId }) => {
          const work = doorWork(sealId, BackgroundWrite.make({}), (review) =>
            fileUnattended(review, reason, abandonedBy).pipe(
              Effect.provideContext(services)
            )
          );

          return jobOf(
            sealId,
            false,
            latch.value,
            (exit) =>
              requestId === undefined
                ? Exit.match(exit, {
                    onFailure: (cause) =>
                      Effect.logWarning(
                        `[directorate] could not save the deadline report for ${sealId}`,
                        cause
                      ),
                    onSuccess: () => Effect.void,
                  })
                : autoReports.reply(
                    requestId,
                    answerOf(exit, () =>
                      Exit.succeed(Function.constUndefined())
                    )
                  ),
            work
          );
        },
        Report: ({ call, prose, requestId }) => {
          const work = doorWork(sealId, call, (review) =>
            fileLiaison(review, prose)
          );

          return jobOf(
            sealId,
            false,
            latch.value,
            (exit) =>
              reports.reply(
                requestId,
                answerOf(exit, (out) => {
                  if (out === undefined) {
                    return gone;
                  }

                  return Result.match(out, {
                    onFailure: (hold) => Exit.fail(hold),
                    onSuccess: ({ md }) => Exit.succeed(md),
                  });
                })
              ),
            work
          );
        },
      });
    }).pipe(Effect.ensuring(forgetLatch(request?.requestId)));

  /** The review's `refreshing`: directorate_refresh, re-pinning the moved target and capturing it again. */
  const refresh = (sealId: SealId, request: RefreshRequest | undefined) =>
    Effect.suspend(() => {
      const latch = latchOf(request?.requestId);

      if (request === undefined || Option.isNone(latch)) {
        return adopted(sealId, "cancelled").pipe(
          Effect.provideService(Records, store)
        );
      }

      const { call, requestId } = request;

      const work = doorWork(sealId, call, (review) =>
        refreshed(review).pipe(Effect.provideContext(services))
      );

      return jobOf(
        sealId,
        false,
        latch.value,
        (exit) =>
          refreshes.reply(
            requestId,
            answerOf(exit, (out) =>
              out === undefined ? gone : Exit.succeed(out)
            )
          ),
        work
      );
    }).pipe(Effect.ensuring(forgetLatch(request?.requestId)));

  /** The live Sessions, for the actors' own effects; ready once built below. */
  const ready = yield* Deferred.make<typeof Sessions.Service>();

  let asked = 0;

  /** A request id of this activation's own, for a capture or a settings line: never one the Mailroom hands out. */
  const nextRequest = (kind: string) => {
    asked += 1;

    return RequestIdSchema.make(`${mailroom.epoch}:${kind}:${asked}`);
  };

  const desk = ReviewDesk.of({
    cancel: (requestId) =>
      Effect.suspend(() => {
        const latch = cancels.get(requestId);

        return latch ? Deferred.succeed(latch, true) : Effect.void;
      }).pipe(Effect.asVoid),
    file,
    line: ({ line, requestIds, served }) =>
      Effect.forEach(
        requestIds,
        (requestId) =>
          lines.reply(
            requestId,
            Exit.succeed(served ? Option.some(line) : Option.none())
          ),
        { discard: true }
      ),
    loadedAt: () => Ref.getUnsafe(loaded),
    refresh,
    take: (requestId) =>
      Effect.sync(() => {
        const job = jobs.get(requestId);
        jobs.delete(requestId);

        return Option.fromNullishOr(job);
      }),
  });

  const office = yield* mailroom
    .office({
      accepted: (snapshot) => snapshot.context.accepted,
      busy: (snapshot) => snapshot.hasTag("busy"),
      cancel: (requestId) => ({ requestId, type: "cancel" as const }),
      claim: reviewClaim,
      hydrate: (id: SealId) =>
        Effect.gen(function* hydrate() {
          const sessions = yield* Deferred.await(ready);
          const key = reviewClaim(id);
          const capture = captures.get(id);
          captures.delete(id);

          // A new review is captured in its actor; any other is read once, consistently: its seal and store version.
          const stored =
            capture === undefined ? yield* store.open(id) : undefined;

          // Brought up only to serve a read (an observer finding no writer anywhere), or by a bureau built unarmed (one
          // whose caller settles runs itself): it asks nothing of the host yet.
          const armed = yield* Deferred.isDone(armedAt);
          const quiet = reading.delete(id) || !armed;

          // A write its last writer queued and never applied: this writer reconciles at once (a quiet one leaves the mark
          // for the next).
          const owed = !quiet && (yield* claims.takeReconcile(key));

          const actor = yield* createEffectActor(reviewMachine, {
            input: {
              at: yield* Clock.currentTimeMillis,
              capture,
              id,
              loadedAt: yield* Ref.get(loaded),
              owed,
              quiet,
              seal: stored?.seal,
              version: stored?.version,
            },
          }).pipe(Effect.provideService(Sessions, sessions));

          // Its start, every committed change, and every move of the budget's phase are announced process-wide: an
          // observer in another activation reads the committed seal again then. Its stop is announced by its Pump, once
          // the claim is released.
          yield* snapshots(actor).pipe(
            Stream.map((snapshot) => ({
              seal: snapshot.context.seal,
              window: statePaths(snapshot.value).find((at) =>
                at.startsWith("open.window.")
              ),
            })),
            Stream.changesWith(
              (a, b) => a.seal === b.seal && a.window === b.window
            ),
            Stream.runForEach(() => claims.announce(key)),
            Effect.forkScoped
          );

          return actor;
        }),
      // An out-of-band change to the stored seal (a repair, another process) is adopted before the next command.
      stale: (id, snapshot) => {
        const held = snapshot.context.version;

        return held === undefined
          ? Effect.succeedNone
          : store.version(id).pipe(
              Effect.map((version) =>
                sameVersion(version, held)
                  ? Option.none()
                  : Option.some({ type: "STORE_CHANGED" as const })
              ),
              Effect.orElseSucceed(() => Option.none())
            );
      },
      yielding: () => ({ type: "YIELD" as const }),
    })
    .pipe(Effect.provideService(ReviewDesk, desk));

  /**
   * Runs `work` as the review's next command: its actor's `transacting` takes it and runs it uninterruptibly but for what
   * `work` runs through `guard` (unless `whole`), which a cancel (the caller interrupted) stops before its commit: `guard`
   * then hands back none. The answer is given in the same uninterruptible region as the commit, and the actor adopts only
   * what was committed.
   */
  const command = Effect.fn("Review.command")(function* command<A, E>(
    sealId: SealId,
    whole: boolean,
    work: (
      guard: <X, EX>(
        effect: Effect.Effect<X, EX>
      ) => Effect.Effect<Option.Option<X>, EX>
    ) => Effect.Effect<Finished<A>, E>
  ) {
    const reply = yield* Deferred.make<A, E>();
    const cancel = yield* Deferred.make<true>();
    let taken: RequestId | undefined;

    const job = (requestId: RequestId): DoorJob =>
      jobOf(
        sealId,
        whole,
        cancel,
        (exit) =>
          Deferred.done(reply, exit).pipe(
            Effect.andThen(doors.reply(requestId, Exit.succeed(true))),
            Effect.andThen(forgetLatch(requestId))
          ),
        work
      );

    yield* office
      .ask(doors, sealId, (requestId) => {
        taken = requestId;
        jobs.set(requestId, job(requestId));
        cancels.set(requestId, cancel);

        return { requestId, type: "TRANSACT" as const };
      })
      .pipe(
        Effect.onInterrupt(() => Deferred.succeed(cancel, true)),
        Effect.ensuring(
          Effect.sync(() => {
            // A job the actor took drops its own latch when it ends: a cancel may still reach it until then.
            if (taken !== undefined && jobs.delete(taken)) {
              cancels.delete(taken);
            }
          })
        )
      );

    return yield* Deferred.await(reply);
  });

  /**
   * A write to the review that its caller does not own: a hook's or the tap's (`Sessions.post`). It is queued on the
   * review's Pump (Mailroom `post`) and runs as the review's next command in its turn, then `then` hears how it ended:
   * its output, its failure, or why it never ran (the activation closed or stood down first, its writer stopped, or it
   * ran out of time). The write and `then` belong to the activation from now on, so a caller that stops waiting loses
   * nothing, and `then` answers for it. `settled`: the write's outcome, for a caller that waits on it.
   */
  const post = <T extends Revision<unknown>, E>(
    sealId: SealId,
    writer: Quiet,
    transition: (review: DoorReview) => Effect.Effect<T, E>,
    then: (
      exit: Exit.Exit<T["out"] | undefined, DoorError | E>
    ) => Effect.Effect<void>
  ) =>
    Effect.gen(function* posted() {
      const reply = yield* Deferred.make<T["out"] | undefined, DoorError | E>();

      /** The write's outcome once `then` has heard it: what a waiting caller hears. */
      const settled = yield* Deferred.make<
        T["out"] | undefined,
        DoorError | E
      >();

      const cancel = yield* Deferred.make<true>();
      let taken: RequestId | undefined;

      const work = doorWork(sealId, writer, transition);

      const heard = (exit: Exit.Exit<unknown, DoorError | E>) =>
        Effect.gen(function* heardOutcome() {
          // Never taken (its Pump stopped before it ran): nothing will run it.
          if (taken !== undefined && jobs.delete(taken)) {
            cancels.delete(taken);
          }

          const outcome = Exit.isSuccess(exit)
            ? yield* Effect.exit(Deferred.await(reply))
            : Exit.failCause(exit.cause);

          yield* then(outcome).pipe(
            Effect.ensuring(Deferred.done(settled, outcome))
          );
        });

      yield* office.post(
        doors,
        sealId,
        (requestId) => {
          taken = requestId;
          cancels.set(requestId, cancel);
          jobs.set(
            requestId,
            jobOf(
              sealId,
              false,
              cancel,
              (exit) =>
                Deferred.done(reply, exit).pipe(
                  Effect.andThen(doors.reply(requestId, Exit.succeed(true))),
                  Effect.andThen(forgetLatch(requestId))
                ),
              work
            )
          );

          return { requestId, type: "TRANSACT" as const };
        },
        heard
      );

      return { settled: Deferred.await(settled) };
    });

  /**
   * Sends the review a command its own busy state runs (`REPORT`, `AUTO_REPORT`, `REFRESH`) and waits for the answer on
   * `channel`. Interrupting the caller trips the command's latch, which stops it before its commit, never inside it.
   */
  const typed = <A, E>(
    channel: Channel<A, E>,
    sealId: SealId,
    event: (requestId: RequestId) => EventFromLogic<typeof reviewMachine>
  ) =>
    Effect.gen(function* typedCommand() {
      const cancel = yield* Deferred.make<true>();
      let issued: RequestId | undefined;

      return yield* office
        .ask(channel, sealId, (requestId) => {
          issued = requestId;
          cancels.set(requestId, cancel);

          return event(requestId);
        })
        .pipe(
          Effect.onInterrupt(() => Deferred.succeed(cancel, true)),
          Effect.ensuring(Effect.suspend(() => forgetLatch(issued)))
        );
    });

  // ---------- a new review ----------

  /**
   * Captures the new review `capture` describes in its own actor (Review.capturing): the attempt runs in the new seal's
   * directory, then its first seal and ledger are committed as one pair, and the review opens. Interrupting the caller
   * cancels the capture before its commit, never inside it; a capture that fails or is cancelled before it commits leaves
   * nothing behind (its directory goes; a pair commit that was written stays) and the actor ends. `cancel`, when given,
   * is a latch its caller trips to cancel it the same way without being interrupted: the caller then still hears
   * whether it committed. The attempt's output.
   */
  const capture = Effect.fn("Review.capture")(function* capture<A, E, R>(
    id: SealId,
    attempt: Effect.Effect<Opened<A>, E, R>,
    latch?: Deferred.Deferred<true>
  ) {
    const caller = yield* Effect.context<R>();
    const cancel = latch ?? (yield* Deferred.make<true>());
    const requestId = nextRequest("capture");

    /** The attempt, until the latch trips, in the new seal's directory, then the pair it captured, committed. */
    const committed = (
      restore: <X, EX, RX>(
        effect: Effect.Effect<X, EX, RX>
      ) => Effect.Effect<X, EX, RX>
    ) =>
      openReview(
        id,
        Effect.gen(function* captured() {
          const opened = yield* restore(
            latched(cancel)(Effect.provideContext(attempt, caller))
          );

          return Option.isSome(opened)
            ? opened.value
            : yield* new CaptureCancelled({});
        })
      ).pipe(Effect.provideService(Records, store));

    const reply = yield* Deferred.make<
      A,
      Effect.Error<ReturnType<typeof committed>> | WriterStopped
    >();

    // Only the attempt is interruptible: the latch or the actor stopping ends it before the commit, never inside it.
    const job: DoorJob = Effect.uninterruptibleMask((restore) =>
      committed(restore).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.gen(function* answered() {
            // Stopped with its actor (a reload, a handover): nothing was committed, and the caller hears the writer
            // stopped.
            yield* Deferred.done(
              reply,
              Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
                ? Exit.fail(new WriterStopped({ key: reviewClaim(id) }))
                : exit.pipe(Exit.map(({ out }) => out))
            );
            cancels.delete(requestId);

            return yield* Exit.match(exit, {
              onFailure: () => adopted(id, "refused"),
              onSuccess: ({ seal, version }) =>
                adopted(id, "revised", { seal, version }),
            });
          })
        )
      )
    ).pipe(
      Effect.provideService(ReviewDesk, desk),
      Effect.provideService(Records, store)
    );

    jobs.set(requestId, job);
    cancels.set(requestId, cancel);
    captures.set(id, requestId);

    /** The actor's run: it ends when the actor stops; the capture's answer if it gave one by then. */
    const stopped = Effect.gen(function* stopped() {
      yield* Stream.runDrain(office.observe(id));

      if (!(yield* Deferred.isDone(reply))) {
        return yield* new WriterStopped({ key: reviewClaim(id) });
      }

      return yield* Deferred.await(reply);
    });

    // The actor starts capturing as it comes up; it answers through `reply`, or stops before it does.
    return yield* Effect.raceFirst(Deferred.await(reply), stopped).pipe(
      Effect.onInterrupt(() => Deferred.succeed(cancel, true)),
      Effect.ensuring(
        Effect.sync(() => {
          captures.delete(id);

          // Never taken (the actor did not come up): nothing will run it.
          if (jobs.delete(requestId)) {
            cancels.delete(requestId);
          }
        })
      )
    );
  });

  // ---------- the door ----------

  /** What the door itself may fail with, besides the transition's own failures. */
  type DoorError = DoorStepError | MailroomError;

  /**
   * The one door: the review's actor runs the transition through the door's steps (load, guards, transition, commit)
   * and answers with its output. Writers that leave a reported seal alone get nothing back from one. Inside one of the
   * actor's own busy states (the inner door), the seal is written inline instead.
   */
  function mutate<T extends Revision<unknown>, E, R>(
    sealId: SealId,
    writer: Quiet,
    transition: (review: DoorReview) => Effect.Effect<T, E, R>
  ): Effect.Effect<T["out"] | undefined, DoorError | E, R>;
  function mutate<T extends Revision<unknown>, E, R>(
    sealId: SealId,
    writer: Writer,
    transition: (review: DoorReview) => Effect.Effect<T, E, R>
  ): Effect.Effect<T["out"], DoorError | E, R>;
  function mutate<T extends Revision<unknown>, E, R>(
    sealId: SealId,
    writer: Writer,
    transition: (review: DoorReview) => Effect.Effect<T, E, R>
  ) {
    return Effect.gen(function* door() {
      const inner = yield* InnerDoor;
      const wake = isRecoveryWake(writer);

      if (inner.holds(sealId)) {
        const body = Effect.gen(function* inline() {
          const staged = yield* base.stage(sealId, writer, transition);
          yield* inner.adopt(yield* base.commit(sealId, staged));

          return staged.revision?.out;
        });

        return yield* wake ? Effect.uninterruptible(body) : body;
      }

      const caller = yield* Effect.context<R>();

      return yield* command(sealId, wake, (guard) =>
        Effect.gen(function* transact() {
          const staged = yield* guard(
            base.stage(sealId, writer, (review) =>
              transition(review).pipe(Effect.provideContext(caller))
            )
          );

          if (Option.isNone(staged)) {
            return finished(undefined, "cancelled");
          }

          const committed = yield* base.commit(sealId, staged.value);
          const { revision } = staged.value;

          return finished(
            revision?.out,
            revision?.report === undefined ? "revised" : "filed",
            committed
          );
        })
      );
    });
  }

  /**
   * Runs `body` on the committed seal after the guards `call` is subject to, writing nothing and claiming nothing: the
   * live actor's seal when this activation holds the review, the stored seal otherwise. It never waits behind a command.
   */
  /** The committed seal: the live actor's when this activation holds the review, the stored one otherwise. */
  const committed = (sealId: SealId) =>
    Effect.gen(function* committedSeal() {
      const held = (yield* office.peek(sealId)).pipe(
        Option.flatMap((snapshot) =>
          Option.fromNullishOr(snapshot.context.seal)
        )
      );

      return Option.isSome(held) ? held.value : yield* store.load(sealId);
    });

  /**
   * Sessions' `sealFor`, for the reading tools: the committed seal, a participating session bound to it on the way.
   * It writes nothing, claims nothing, and never waits behind a command.
   */
  const sealFor = (sessionID: SessionId, sealId: SealId) =>
    committed(sealId).pipe(
      Effect.flatMap((seal) => base.attend(sessionID, seal))
    );

  const read = <A, E, R>(
    sealId: SealId,
    call: ToolCall,
    body: (seal: Seal) => Effect.Effect<A, E, R>
  ) =>
    Effect.gen(function* lockless() {
      const seal = yield* base.attend(
        call.actor.session,
        yield* committed(sealId)
      );

      yield* base.admitted(seal, call);

      return yield* body(seal);
    });

  // ---------- observing ----------

  /** The review's actor in this activation, while it runs: the Office's own, never a stopped one. */
  const running = (sealId: SealId) =>
    office.actor(sealId).pipe(Effect.map(Option.getOrUndefined));

  /**
   * The stored seal while a writer this activation does not run holds the review (another activation's, or this one's
   * own as it comes up or steps down): read now, then again on each change its holder announces on the Claims bulletin
   * (every commit, phase move, start, and stop) and at the next budget boundary, on the Effect Clock. No timer looks at
   * the store. It ends once the claim moves or the review's actor runs here.
   */
  const elsewhere = (sealId: SealId, holder: string | undefined) =>
    Stream.unwrap(
      Effect.gen(function* subscribed() {
        const key = reviewClaim(sealId);
        const heard = yield* Queue.sliding<true>(1);

        const unsubscribe = yield* claims.subscribe(key, () => {
          Queue.offerUnsafe(heard, true);
        });

        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

        /** Waits for the holder's next announcement, or `bound` milliseconds if that comes first. */
        const announcedOr = (bound: number | undefined) =>
          bound === undefined
            ? Queue.take(heard).pipe(Effect.asVoid)
            : Queue.take(heard).pipe(
                Effect.timeoutOrElse({
                  duration: bound,
                  orElse: () => Effect.succeed(true),
                }),
                Effect.asVoid
              );

        return Stream.unfold(
          Option.none<typeof SeenSchema.Type>(),
          Effect.fnUntraced(function* look(last) {
            if (Option.isSome(last)) {
              const now = yield* Clock.currentTimeMillis;
              const { seal } = last.value;

              const boundary = [
                seal.window.drainsAt,
                DateTime.toEpochMillis(seal.deadline),
              ].find((at) => at > now);

              yield* announcedOr(
                boundary === undefined ? undefined : boundary - now
              );

              const still = yield* claims.holderOf(key);

              if (
                still?.holder !== holder ||
                (yield* running(sealId)) !== undefined
              ) {
                return;
              }
            }

            const version = yield* store
              .version(sealId)
              .pipe(Effect.orElseSucceed(Function.constUndefined));

            if (
              Option.isSome(last) &&
              version !== undefined &&
              sameVersion(version, last.value.version)
            ) {
              return [last.value.seal, last] as const;
            }

            const opened = yield* store.open(sealId);

            return [
              opened.seal,
              Option.some(
                SeenSchema.make({
                  seal: opened.seal,
                  version: opened.version,
                })
              ),
            ] as const;
          })
        );
      })
    );

  /** What an observation may fail with: reading the stored seal, or bringing the review's actor up. */
  type ObserveError =
    | Stream.Error<ReturnType<typeof elsewhere>>
    | MailroomError;

  /**
   * The committed seal now, then again after every committed change to it and whenever its budget phase moves on, until
   * a reported seal ends the stream, each with the phase when it was seen. It follows the review across changes of its
   * writer (a handover, a reload), never taking the writer from another activation: an observer machine
   * (`observerMachine`), hosted in the stream's scope, follows the review's actor while it runs here, the store while a
   * writer elsewhere holds it, and, once no writer has held it for a grace period, its actor brought up here.
   */
  const observe = (sealId: SealId) =>
    Stream.unwrap(
      Effect.gen(function* observing() {
        const key = reviewClaim(sealId);
        const sink = yield* Queue.unbounded<Seal, ObserveError | Cause.Done>();

        /**
         * Sends `seals` to the sink, until a reported seal went (the observation is over), they end (the review moved
         * on), or a read failed (the sink fails with it, and the observation is over).
         */
        const into = <E extends ObserveError>(seals: Stream.Stream<Seal, E>) =>
          seals.pipe(
            Stream.takeUntil((seal) => seal.reportedAt !== undefined),
            Stream.runFoldEffect(
              () => false,
              (_, seal) =>
                Queue.offer(sink, seal).pipe(
                  Effect.as(seal.reportedAt !== undefined)
                )
            ),
            Effect.map((reported) =>
              reported ? ("over" as const) : ("moved" as const)
            ),
            Effect.catchCause((cause) =>
              Queue.failCause(sink, cause).pipe(Effect.as("over" as const))
            )
          );

        const following = observerDeskOf(
          Effect.gen(function* locate() {
            if ((yield* running(sealId)) !== undefined) {
              return { holder: undefined, where: "local" as const };
            }

            const held = yield* claims.holderOf(key);

            return held === undefined
              ? { holder: undefined, where: "unheld" as const }
              : { holder: held.holder, where: "remote" as const };
          }),
          Effect.suspend(() =>
            running(sealId).pipe(
              Effect.flatMap((actor) =>
                actor === undefined
                  ? Effect.succeed("moved" as const)
                  : into(sealsOf(snapshots(actor)))
              )
            )
          ),
          (holder) => into(elsewhere(sealId, holder)),
          // Brought up only to serve the read, it asks nothing of the host at once; the mark goes once it is up.
          Effect.gen(function* adopting() {
            if ((yield* claims.holderOf(key)) !== undefined) {
              return "moved" as const;
            }

            reading.add(sealId);

            const unmark = Effect.sync(() => reading.delete(sealId));

            return yield* into(
              sealsOf(
                office.observe(sealId).pipe(
                  Stream.tap(() => unmark),
                  Stream.ensuring(unmark)
                )
              )
            );
          }),
          Effect.gen(function* announced() {
            const heard = yield* Queue.sliding<true>(1);

            const unsubscribe = yield* claims.subscribe(key, () => {
              Queue.offerUnsafe(heard, true);
            });

            yield* Queue.take(heard).pipe(
              Effect.ensuring(Effect.sync(unsubscribe))
            );
          }),
          Queue.end(sink).pipe(Effect.asVoid)
        );

        yield* createEffectActor(observerMachine).pipe(
          Effect.provideService(ObserverDesk, following)
        );

        return Stream.fromQueue(sink);
      })
    ).pipe(
      Stream.mapEffect((seal) =>
        budget(seal.window).pipe(
          Effect.map(({ phase }) => ObservedSchema.make({ phase, seal }))
        )
      ),
      Stream.changesWith(
        (a, b) => a.seal === b.seal && samePhase(a.phase, b.phase)
      ),
      Stream.takeUntil((seen) => seen.seal.reportedAt !== undefined)
    );

  // ---------- launches in flight ----------

  /** Brings a review's actor up without a command. */
  const adopt = (sealId: SealId) =>
    office
      .observe(sealId)
      .pipe(Stream.take(1), Stream.runDrain, Effect.withSpan("Review.adopt"));

  /**
   * Sends `event` straight to the review's actor while it runs here, never behind a command (launches are heard in
   * every state); it never brings the review up and never claims it. The snapshot after it, or none if the review does
   * not run here: its writer elsewhere, or the next one, starts from the committed seal, whose launching runs are its
   * launches.
   */
  const toReview = (
    sealId: SealId,
    event: EventFromLogic<typeof reviewMachine>
  ) =>
    Effect.gen(function* reach() {
      const actor = yield* running(sealId);

      return actor
        ? yield* sendAndAwait(actor, event).pipe(Effect.option)
        : Option.none();
    });

  /**
   * The states the review's actor is in, as dotted paths (`open.work.refreshing`), now and on every change while it runs
   * here: whether a filing or a refresh is in flight. Empty when it does not run here; it never brings the actor up.
   */
  const states = (sealId: SealId) =>
    Stream.unwrap(
      running(sealId).pipe(
        Effect.map((actor) =>
          actor
            ? snapshots(actor).pipe(
                Stream.map((snapshot) => statePaths(snapshot.value))
              )
            : Stream.empty
        )
      )
    );

  /** The snapshots of the reviews this activation serves now. */
  const runningSnapshots = Effect.gen(function* runningSnapshots() {
    const actors = yield* Effect.forEach(
      yield* office.keys,
      (key) => office.actor(key),
      { concurrency: "unbounded" }
    );

    return actors.flatMap((found) =>
      Option.toArray(found).flatMap((actor) => {
        const now = actor.getSnapshot();

        return isRunning(now) ? [now] : [];
      })
    );
  });

  /**
   * Records on the review that the Liaison of `parent` made subagent call `call` for it, open until `takeOrigin(call)`,
   * and hints the call process-wide, so the subagent tool's return finds the review without bringing any review up.
   */
  const launch = (call: CallId, seal: SealId, parent: SessionId) =>
    claims
      .hintLaunch(call, seal)
      .pipe(
        Effect.andThen(toReview(seal, { call, parent, type: "LAUNCH" })),
        Effect.asVoid
      );

  /**
   * The seals with subagent calls `parent` made still open, reported seals included: those running here, from their
   * actors' launches, and those another activation of the process holds, from their committed seals (a launch is saved
   * before its origin is heard, and stays `launching` there until the subagent tool returns).
   */
  const launchesBy = (parent: SessionId) =>
    Effect.gen(function* openLaunches() {
      const reviews = yield* runningSnapshots;

      const here = reviews.flatMap((snapshot) =>
        snapshot.context.launches.some((l) => l.parent === parent)
          ? [snapshot.context.id]
          : []
      );

      const runningHere = new Set(reviews.map((r) => r.context.id));

      const held = [...(yield* claims.claimedSeals)].filter(
        (id) => !runningHere.has(id)
      );

      const others = yield* Effect.forEach(
        held,
        (id) =>
          store.find(id).pipe(
            Effect.map((seal) =>
              seal?.ownerSession === parent && seal.children.some(isLaunching)
                ? [id]
                : []
            ),
            Effect.orElseSucceed(() => [])
          ),
        { concurrency: IO_CONCURRENCY }
      );

      return new Set([...here, ...others.flat()]);
    });

  /** Whether the review, running here, still has subagent calls open: a reported one lingers while it does. */
  const lingering = (sealId: SealId) =>
    running(sealId).pipe(
      Effect.map(
        (actor) =>
          actor !== undefined && actor.getSnapshot().context.launches.length > 0
      )
    );

  /**
   * Removes `call`'s origin and returns the seal it was launched for: two takes of one call get it once. It never brings
   * a review up, claims one, or reads the store, so a hook may ask it: the origin is taken from the review's actor in one
   * step where that review runs here, and otherwise only the process's hint of the call names the review (the Liaison
   * launched it in another activation, or before a reload). The review's writer elsewhere keeps the origin until the
   * call's result moves the review here, or it ends. None if it was taken, never made here, or the hint is gone.
   */
  const takeOrigin = (call: CallId) =>
    Effect.gen(function* take() {
      const reviews = yield* runningSnapshots;
      const hinted = yield* claims.takeLaunchHint(call);

      const sealId = reviews.find((snapshot) =>
        snapshot.context.launches.some((l) => l.call === call)
      )?.context.id;

      if (sealId === undefined) {
        return hinted;
      }

      const requestId = nextRequest("origin");

      const after = yield* toReview(sealId, {
        call,
        requestId,
        type: "TAKE_ORIGIN",
      });

      return Option.exists(after, (snapshot) =>
        snapshot.context.taken.includes(requestId)
      )
        ? sealId
        : undefined;
    });

  // ---------- the settings line ----------

  /** Asks the review's actor served here for its settings line under `requestId`, and waits for it or the actor's stop. */
  const lineOf = (sealId: SealId, requestId: RequestId) =>
    Effect.gen(function* line() {
      const reply = yield* lines.open(requestId);

      const heard = yield* office.direct(sealId, {
        requestId,
        type: "GET_SETTINGS_LINE",
      });

      const actor = yield* running(sealId);

      if (!heard || actor === undefined) {
        return Option.none<string | undefined>();
      }

      return yield* Effect.raceFirst(
        Deferred.await(reply).pipe(Effect.flatten),
        waitFor(actor, () => false).pipe(
          Effect.ignore,
          Effect.as(Option.none<string | undefined>())
        )
      );
    });

  /**
   * The open review's frozen `[directorate settings]` line (none when the settings set nothing), asked of its live actor
   * straight away, never behind a command in flight: the session prefix hook may fire from inside a host call the
   * review itself is making. None when no actor runs the review here, or it did not serve the line (it is not open, or
   * did not answer within the hook's deadline): the caller then reads its settings unfrozen.
   */
  const settingsLine = (sealId: SealId) =>
    Effect.suspend(() => {
      const requestId = nextRequest("settings");

      return lineOf(sealId, requestId).pipe(
        beforeHookDeadline("the review's settings line"),
        Effect.orElseSucceed(() => Option.none<string | undefined>()),
        Effect.ensuring(lines.forget(requestId))
      );
    });

  // ---------- live writers ----------

  /**
   * Runs `body` while the review stands still: ActiveSeal's `quiesced`. It runs as the review's next command, once any
   * unfinished pair commit is finished. Failing to reach the review is SealUnavailable.
   */
  const quiesced = <A, E, R>(sealId: SealId, body: Effect.Effect<A, E, R>) =>
    Effect.gen(function* quiesce() {
      const caller = yield* Effect.context<Exclude<R, Scope.Scope>>();

      const held = yield* command(sealId, false, (guard) =>
        guard(
          Effect.exit(
            store.settle(sealId).pipe(
              Effect.mapError(
                (failure) =>
                  new SealUnavailable({
                    message: failure.message,
                    seal: sealId,
                  })
              ),
              Effect.andThen(Effect.provideContext(Effect.scoped(body), caller))
            )
          )
        ).pipe(
          Effect.map((exit) =>
            finished(exit, Option.isSome(exit) ? "unchanged" : "cancelled")
          )
        )
      ).pipe(
        Effect.mapError(
          (failure) =>
            new SealUnavailable({ message: failure.message, seal: sealId })
        )
      );

      return yield* Option.match(held, {
        onNone: () => Effect.interrupt,
        onSome: (exit) => exit,
      });
    });

  /**
   * ActiveSeal's `claimed`: the review has a live writer in this process (any activation holds its claim, or its actor
   * runs here), or a session of this activation is bound to it.
   */
  const claimed = (sealId: SealId) =>
    Effect.all([
      claims.holderOf(reviewClaim(sealId)),
      office.peek(sealId),
      base.boundSeals,
    ]).pipe(
      Effect.map(
        ([holder, local, bound]) =>
          holder !== undefined || Option.isSome(local) || bound.has(sealId)
      )
    );

  /**
   * `RECONCILE` told to a review not running here, bringing it up, on a fiber of the activation's own (Mailroom
   * `detach`) that no caller waits for: an activation that is closing takes no new writer, and the owed mark the caller
   * left makes the review's next writer reconcile as it comes up.
   */
  const told = (sealId: SealId) =>
    mailroom.detach(
      office.tell(sealId, { type: "RECONCILE" as const }).pipe(
        Effect.catchTag("MailroomClosed", () => Effect.void),
        recover(`could not reconcile review ${sealId}`)
      )
    );

  /**
   * Marks a gap in the review's events: it settles its runs from the host's record once it is idle. Never waits behind
   * a command, nor for a review to come up: a review running here hears `RECONCILE` at once, in any state (its root
   * handles it); one that does not is marked owed (its next writer in the process reconciles as it comes up) and brought
   * up without anyone waiting for it.
   */
  const reconcile = (sealId: SealId) =>
    office.direct(sealId, { type: "RECONCILE" }).pipe(
      Effect.flatMap((heard) =>
        heard
          ? Effect.void
          : claims
              .oweReconcile(reviewClaim(sealId))
              .pipe(Effect.andThen(told(sealId)))
      ),
      Effect.asVoid
    );

  /** directorate_report: the review's `filing` state runs the Liaison's filing. */
  const report = (
    sealId: SealId,
    call: ToolCall,
    prose: typeof ProseSchema.Type
  ) =>
    typed(reports, sealId, (requestId) => ({
      call,
      prose,
      requestId,
      type: "REPORT" as const,
    })).pipe(Effect.withSpan("Review.report"));

  /** An unattended filing: the review's `filing` state files it without its Liaison. */
  const autoReport = (
    sealId: SealId,
    reason: string,
    abandonedBy?: SessionId
  ) =>
    typed(autoReports, sealId, (requestId) => ({
      abandonedBy,
      reason,
      requestId,
      type: "AUTO_REPORT" as const,
    })).pipe(Effect.withSpan("Review.autoReport"));

  /**
   * `Sessions.hinted`, for a hook: first the cheapest authoritative answer, the committed seal of the review the
   * session's process-wide hint names, from its actor running here (no host read, no disk read, no wait); only when no
   * actor runs it here, or it no longer counts the session in, the base lookup (host and disk reads, within the hook's
   * deadline).
   */
  const hinted = (sessionID: SessionId) =>
    Effect.gen(function* liveFirst() {
      const hint = yield* claims.sealHint(sessionID);

      const live =
        hint === undefined
          ? Option.none()
          : (yield* office.peek(hint)).pipe(
              Option.flatMap((snapshot) =>
                Option.fromNullishOr(snapshot.context.seal)
              )
            );

      if (
        Option.isSome(live) &&
        !live.value.reportedAt &&
        takesPart(live.value, sessionID)
      ) {
        return live.value;
      }

      return yield* base.hinted(sessionID);
    });

  const sessions = Sessions.of({
    active: base.active,
    agent: base.agent,
    autoReport,
    bind: base.bind,
    boundSeals: base.boundSeals,
    boundTo: base.boundTo,
    /**
     * Ends every session's work on a reported seal: running children stop, its bindings go, and its owner's Binding is
     * told to remove the owner's marker if it still names the seal (the Binding serializes every write of a session's
     * marker, so an old review's close never erases a newer review's marker). It never waits for the review's actor
     * or for that Binding, so the actor's own epilogue may call it, even while the Binding is retiring this review.
     * Before the session bindings are registered (a bureau built without them) the marker is compared and removed
     * here.
     */
    close: Effect.fn("Sessions.close")(function* close(seal: Seal) {
      yield* base.release(seal);

      const owner = seal.ownerSession;

      if (owner) {
        yield* Option.match(yield* Ref.get(clearer), {
          onNone: () => base.removeMarkerIf(owner, seal.id),
          onSome: (clear) => clear(owner, seal.id),
        });
      }
    }),
    directory: base.directory,
    hinted,
    info: base.info,
    interrupt: base.interrupt,
    launch,
    launchesBy,
    lingering,
    mutate,
    notify: base.notify,
    observe,
    post,
    read,
    reconcile,
    recordedSeal: base.recordedSeal,
    report,
    sealFor,
    takeOrigin,
  });

  yield* Deferred.succeed(ready, sessions);

  /**
   * Whether a review is this Location's: sealed here, or of its repository. (Session hints are process-wide, shared
   * with every other Location, so a hinted session says nothing about whose review it is.)
   */
  const isHome = Effect.gen(function* isHome() {
    const repo = yield* myRepo;

    return (seal: Seal) =>
      seal.host === host.location.directory ||
      (repo !== undefined && seal.repo === repo);
  });

  /**
   * This Location's open reviews: one sealed here (wherever its repository is), and any review of its repository. Other
   * Locations' records are read quietly.
   */
  const home = isHome.pipe(Effect.flatMap(store.openSeals));

  /** This Location's reported reviews whose filing's epilogue is still owed: a stop came between the two. */
  const owed = Effect.gen(function* owed() {
    const mine = yield* isHome;

    const seals = yield* Effect.forEach(
      yield* store.owedEpilogues,
      store.find,
      {
        concurrency: IO_CONCURRENCY,
      }
    );

    return seals.filter(
      (seal): seal is Seal =>
        seal !== undefined && seal.reportedAt !== undefined && mine(seal)
    );
  });

  return {
    activeSeal: ActiveSeal.of({
      active: base.active,
      claimed,
      directory: base.directory,
      quiesced,
    }),
    adopt,
    /**
     * Arms a bureau built unarmed: `at` is when its activation loaded (only reviews sealed before then may be woken), and
     * from now on a review past its deadline and grace period files itself. A bureau armed already keeps its time.
     */
    arm,
    /** Whether the bureau is armed: its reviews do unattended work on their own. */
    armed: Deferred.isDone(armedAt),
    /**
     * The Station's boot: every home open review's actor comes up, keeping its own clock and watch from now on, and
     * every home reported review whose filing's epilogue a stop cut short comes up to finish it.
     */
    boot: Effect.all([home, owed]).pipe(
      // A hook never scans the store: a restart lost the process's hints, so each open home review's Liaison and
      // dispatched sessions are hinted to it again (a hint the process already holds stays), and a hook finds their
      // review by them, from its actor here, without reading the host or the disk.
      Effect.tap(([open]) =>
        Effect.forEach(
          open.flatMap((seal) =>
            [
              seal.ownerSession,
              ...seal.children.map((child) => child.session),
            ].flatMap((session) =>
              session ? [[session, seal.id] as const] : []
            )
          ),
          ([session, sealId]) => claims.rehintSeal(session, sealId),
          { discard: true }
        )
      ),
      Effect.map(([open, reported]) => [...open, ...reported]),
      Effect.flatMap((seals) =>
        Effect.forEach(
          seals,
          (seal) =>
            adopt(seal.id).pipe(
              Effect.as(false),
              // The activation took no new writer (it stood down or closes): the boot failed, and runs again.
              Effect.catchTag("MailroomClosed", () => Effect.succeed(true)),
              recover(`could not adopt review ${seal.id}`),
              Effect.map((refused) => refused === true)
            ),
          { concurrency: IO_CONCURRENCY }
        )
      ),
      Effect.flatMap((refused) =>
        refused.some(Function.identity)
          ? Effect.fail(new MailroomClosed({ key: "this Location's reviews" }))
          : Effect.void
      ),
      Effect.withSpan("Review.boot")
    ),
    capture,
    /**
     * The Station's gap: the host's event stream (re)started with no replay, so every review live here and every home
     * open review settles its runs from the host's records. It never waits for a review to come up: one running here
     * hears it at once, any other is marked owed and brought up on the activation's own fiber.
     */
    gap: Effect.gen(function* gap() {
      const reviews = yield* office.keys;

      const ids = new Set([
        ...reviews,
        ...(yield* home).map((seal) => seal.id),
      ]);

      yield* Effect.forEach(ids, reconcile, {
        concurrency: IO_CONCURRENCY,
        discard: true,
      });
    }).pipe(Effect.withSpan("Review.gap")),
    /**
     * The session markers' raw steps, for the session's Binding alone, which serializes them process-wide: put a review
     * on the session's marker, remove it if it still names a seal, and move a taken-over review's session binding.
     * `clearWith` hands the bureau how to tell a session's Binding to remove a marker (`Sessions.close` does).
     */
    markers: {
      clearWith: (clear: ClearMarker) => Ref.set(clearer, Option.some(clear)),
      moveBinding: base.moveBinding,
      put: base.putMarker,
      removeIf: base.removeMarkerIf,
    },
    /** Whether a review is this Location's: the home rule boot adoption and intent repair go by. */
    mine: isHome,
    reconcile,
    /** directorate_refresh: the review's `refreshing` state re-pins the moved target and captures it again. */
    refresh: (sealId: SealId, call: ToolCall) =>
      typed(refreshes, sealId, (requestId) => ({
        call,
        requestId,
        type: "REFRESH" as const,
      })).pipe(Effect.withSpan("Review.refresh")),
    sessions,
    settingsLine,
    states,
  };
});

/**
 * The bureau's surface beyond the Sessions port: `arm` hands it when this activation loaded and the report slice's
 * unattended filer, `capture` captures and commits a new review in its own actor, `settingsLine` asks an open review for
 * its frozen settings line, `adopt` brings a review's actor up without a command, `reconcile` marks a gap in its events
 * (it settles runs from the host's record once idle), and `boot` and `gap` do both for every home review. `sessions` is
 * the live port, and `activeSeal` records' view of it.
 */
export class ReviewBureau extends Context.Service<
  ReviewBureau,
  Effect.Success<ReturnType<typeof make>>
>()("directorate/ReviewBureau") {}

/** ReviewBureau, Sessions, and records' ActiveSeal port, all over one Review Office. */
const layerOf = (armedOnBuild: boolean) =>
  Layer.effect(ReviewBureau, make(armedOnBuild)).pipe((layer) =>
    Layer.mergeAll(
      Layer.effect(
        Sessions,
        Effect.map(Effect.service(ReviewBureau), (b) => b.sessions)
      ),
      Layer.effect(
        ActiveSeal,
        Effect.map(Effect.service(ReviewBureau), (b) => b.activeSeal)
      )
    ).pipe(Layer.provideMerge(layer))
  );

/**
 * The activation's bureau, armed as it is built: its load time is the build's, so no review can come up before it is
 * armed (the composition root builds it before it registers a tool, hook, or the Station).
 */
export const armedBureauLayer = layerOf(true);

/**
 * A bureau built unarmed, for a test whose caller settles a review's runs itself: no review does unattended work on its
 * own until `arm` hands it the load time.
 */
export const bureauLayer = layerOf(false);
