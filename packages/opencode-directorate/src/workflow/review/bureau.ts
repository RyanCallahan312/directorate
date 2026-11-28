// The Review bureau: the live Sessions and ActiveSeal, backed by one Review actor per seal behind the activation's
// Mailroom. Every write to a review is a command to its actor, which runs the caller's transition in `transacting`, under
// the seal's lock, and commits before it answers; the session bindings, markers, and host records are the same as the
// lock-based door's. ReviewBureau is the rest of the bureau's surface: arming the unattended filer, a review's owed
// unattended work on demand, and what the Station does with this Location's reviews: adopting them at boot and
// reconciling them after a gap in the host's events.
import { createEffectActor } from "@xstate/effect";
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  HashMap,
  Layer,
  Option,
  Ref,
  Schema,
  Stream,
} from "effect";
import type { Scope } from "effect";

import { orWarn, recover } from "../../platform/error.ts";
import type { CallId, SessionId } from "../../platform/host-id.ts";
import { Git, Host, Mailroom, reviewClaim } from "../../platform/platform.ts";
import type { MailroomError, RequestId } from "../../platform/platform.ts";
import {
  ActiveSeal,
  Records,
  sameVersion,
  SealUnavailable,
} from "../../records/records.ts";
import { isRecoveryWake } from "../../seal/door.ts";
import type { Quiet, Revision, ToolCall, Writer } from "../../seal/door.ts";
import type { Seal } from "../../seal/record.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { ObservedSchema, Sessions, sessionsBase } from "../../seal/seal.ts";
import type {
  DoorReview,
  DoorStepError,
  LaunchSchema,
} from "../../seal/seal.ts";
import { reviewMachine } from "./actor.ts";
import { adopted, InnerDoor, ReviewDesk } from "./logic.ts";
import type { DoorJob, OutcomeSchema } from "./logic.ts";
import { budget, PhaseSchema } from "./window.ts";

const samePhase = Schema.toEquivalence(PhaseSchema);

/** Files a review without its Liaison: the composition root hands the report slice's filer to the bureau. */
type AutoReport = (
  sealId: SealId,
  reason: string,
  abandonedBy?: SessionId
) => Effect.Effect<void, unknown>;

/** What a command's work hands back: its output for the caller, how it ended, and the seal as it left it. */
const finished = <A>(
  out: A,
  outcome: typeof OutcomeSchema.Type,
  seal?: Seal
) => ({ out, outcome, seal });

type Finished<A> = ReturnType<typeof finished<A>>;

const make = Effect.gen(function* make() {
  const base = yield* sessionsBase;
  const { store } = base;
  const mailroom = yield* Mailroom;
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

  /** When this activation loaded: only reviews sealed before it may be woken. `arm` sets it as the plugin registers. */
  let loadedAt = yield* Clock.currentTimeMillis;
  /** The report slice's unattended filer, once `arm` hands it over. */
  const filer = yield* Ref.make(Option.none<AutoReport>());
  /** Door jobs left for a review actor, by request id, until its `transacting` takes them. */
  const jobs = new Map<RequestId, DoorJob>();
  /** Each door job's cancellation latch, by request id, while its command is asked. */
  const cancels = new Map<RequestId, Deferred.Deferred<true>>();
  /** Every door command's answer: the job answers its caller itself, then tells the Mailroom it has. */
  const doors = yield* mailroom.channel<true, never>();
  /**
   * A sweep's CHECK, answered once the review's unattended work it found owed is done. Like the sweep it replaces, it
   * waits as long as that work takes (each step bounds its own host calls).
   */
  const checks = yield* mailroom.channel<true, never>(Duration.infinity);
  /** The live Sessions, for the actors' own effects; ready once built below. */
  const ready = yield* Deferred.make<typeof Sessions.Service>();

  /** Subagent call -> the seal and Liaison session it was launched for, until the subagent tool returns. */
  const launches = yield* Ref.make(
    HashMap.empty<CallId, typeof LaunchSchema.Type>()
  );

  /** Seal id -> how many of this instance's commands are at its actor now. */
  const writing = yield* Ref.make(HashMap.empty<SealId, number>());
  /** Each memo table's way to free a reported seal's entry. */
  const memos = new Set<(sealId: SealId) => void>();

  const freeMemos = (sealId: SealId) => {
    for (const free of memos) {
      free(sealId);
    }
  };

  const lingering = (sealId: SealId) =>
    Ref.get(launches).pipe(
      Effect.map((m) => [...HashMap.values(m)].some((l) => l.seal === sealId))
    );

  const desk = ReviewDesk.of({
    answer: (requestId) =>
      checks.reply(requestId, Exit.succeed(true)).pipe(Effect.asVoid),
    autoReport: (sealId, reason) =>
      Ref.get(filer).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (file) => file(sealId, reason).pipe(Effect.ignore),
          })
        )
      ),
    cancel: (requestId) =>
      Effect.suspend(() => {
        const latch = cancels.get(requestId);

        return latch ? Deferred.succeed(latch, true) : Effect.void;
      }).pipe(Effect.asVoid),
    filed: (sealId) => Effect.sync(() => freeMemos(sealId)),
    lingering,
    loadedAt: () => loadedAt,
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
          // One consistent read: the seal and the store version it came from.
          const { seal, version } = yield* store.open(id);

          return yield* createEffectActor(reviewMachine, {
            input: {
              at: yield* Clock.currentTimeMillis,
              id,
              lingers: yield* lingering(id),
              loadedAt,
              seal,
              version,
            },
          }).pipe(Effect.provideService(Sessions, sessions));
        }),
      // An out-of-band change to the stored seal (a repair, another process) is adopted before the next command.
      stale: (id, snapshot) =>
        store.version(id).pipe(
          Effect.map((version) =>
            sameVersion(version, snapshot.context.version)
              ? Option.none()
              : Option.some({ type: "STORE_CHANGED" as const })
          ),
          Effect.orElseSucceed(() => Option.none())
        ),
      yielding: () => ({ type: "YIELD" as const }),
    })
    .pipe(Effect.provideService(ReviewDesk, desk));

  type LockError = Effect.Error<
    ReturnType<typeof store.withLock<never, never, never>>
  >;

  /** Counts a command at `sealId`'s actor while `body` runs: `claimed` lists the seal meanwhile. */
  const inDoor = <A, E, R>(sealId: SealId, body: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Ref.update(writing, (m) =>
        HashMap.set(
          m,
          sealId,
          Option.getOrElse(HashMap.get(m, sealId), () => 0) + 1
        )
      ),
      () => body,
      () =>
        Ref.update(writing, (m) => {
          const left = Option.getOrElse(HashMap.get(m, sealId), () => 1) - 1;

          return left > 0
            ? HashMap.set(m, sealId, left)
            : HashMap.remove(m, sealId);
        })
    );

  /**
   * Runs `work` as the review's next command: its actor's `transacting` takes it, and under the seal's lock runs it
   * uninterruptibly but for what `work` runs through `guard` (unless `whole`), which a cancel (the caller interrupted)
   * stops before its commit: `guard` then hands back none. The answer is given in the same uninterruptible region as
   * the commit, and the actor adopts only what was committed.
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
    const reply = yield* Deferred.make<A, E | LockError>();
    const cancel = yield* Deferred.make<true>();
    let asked: RequestId | undefined;

    const job = (requestId: RequestId): DoorJob =>
      store
        .withLock(
          sealId,
          Effect.uninterruptibleMask((restore) =>
            work((effect) =>
              whole
                ? Effect.asSome(effect)
                : Effect.raceFirst(
                    restore(Effect.asSome(effect)),
                    Deferred.await(cancel).pipe(Effect.as(Option.none()))
                  )
            )
          )
        )
        .pipe(
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.gen(function* answered() {
              yield* Deferred.done(
                reply,
                exit.pipe(Exit.map(({ out }) => out))
              );
              yield* doors.reply(requestId, Exit.succeed(true));
              cancels.delete(requestId);

              return yield* Exit.match(exit, {
                onFailure: () => adopted(sealId, "refused"),
                onSuccess: (done) => adopted(sealId, done.outcome, done.seal),
              });
            })
          ),
          Effect.uninterruptible,
          Effect.provideService(ReviewDesk, desk),
          Effect.provideService(Records, store)
        );

    yield* inDoor(
      sealId,
      office.ask(doors, sealId, (requestId) => {
        asked = requestId;
        jobs.set(requestId, job(requestId));
        cancels.set(requestId, cancel);

        return { requestId, type: "TRANSACT" as const };
      })
    ).pipe(
      Effect.onInterrupt(() => Deferred.succeed(cancel, true)),
      Effect.ensuring(
        Effect.sync(() => {
          // A job the actor took drops its own latch when it ends: a cancel may still reach it until then.
          if (asked !== undefined && jobs.delete(asked)) {
            cancels.delete(asked);
          }
        })
      )
    );

    return yield* Deferred.await(reply);
  });

  // ---------- the door ----------

  /** What the door itself may fail with, besides the transition's own failures. */
  type DoorError = LockError | DoorStepError | MailroomError;

  /**
   * The one door: the review's actor runs the transition through the door's steps (load, guards, transition, commit)
   * and answers with its output. Writers that leave a reported seal alone get nothing back from one. Inside one of the
   * actor's own busy states (the inner door), the seal is written inline, under its lock, instead.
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

        return yield* store.withLock(
          sealId,
          wake ? Effect.uninterruptible(body) : body
        );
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

          const seal = yield* base.commit(sealId, staged.value);
          const { revision } = staged.value;

          return finished(
            revision?.out,
            revision?.report === undefined ? "revised" : "filed",
            seal
          );
        })
      );
    });
  }

  /**
   * Runs `body` on the committed seal after the guards `call` is subject to, writing nothing and claiming nothing: the
   * live actor's seal when this activation holds the review, the stored seal otherwise. It never waits behind a command.
   */
  const read = <A, E, R>(
    sealId: SealId,
    call: ToolCall,
    body: (seal: Seal) => Effect.Effect<A, E, R>
  ) =>
    Effect.gen(function* lockless() {
      const held = yield* office.peek(sealId);

      const seal = yield* base.attend(
        call.actor.session,
        Option.isSome(held)
          ? held.value.context.seal
          : yield* store.load(sealId)
      );

      yield* base.admitted(seal, call);

      return yield* body(seal);
    });

  // ---------- observing ----------

  /**
   * The committed seal now, then again after every committed change to it and whenever its budget phase moves on, until
   * a reported seal ends the stream: the live review's snapshots, each with the phase when it was seen.
   */
  const observe = (sealId: SealId) =>
    office.observe(sealId).pipe(
      Stream.mapEffect((snapshot) =>
        budget(snapshot.context.seal.window).pipe(
          Effect.map(({ phase }) =>
            ObservedSchema.make({ phase, seal: snapshot.context.seal })
          )
        )
      ),
      Stream.changesWith(
        (a, b) => a.seal === b.seal && samePhase(a.phase, b.phase)
      ),
      Stream.takeUntil((seen) => seen.seal.reportedAt !== undefined)
    );

  // ---------- launches in flight ----------

  /** Records that the Liaison of `parent` made subagent call `call` for `seal`, open until `takeOrigin(call)`. */
  const launch = (call: CallId, seal: SealId, parent: SessionId) =>
    Ref.update(launches, HashMap.set(call, { parent, seal }));

  /** The seals of the subagent calls `parent` made that are still open, reported seals included. */
  const launchesBy = (parent: SessionId) =>
    Ref.get(launches).pipe(
      Effect.map(
        (m) =>
          new Set(
            [...HashMap.values(m)].flatMap((l) =>
              l.parent === parent ? [l.seal] : []
            )
          )
      )
    );

  /** Removes `call`'s origin and returns the seal it was launched for, in one step; none if it was taken or never made. */
  const takeOrigin = (call: CallId) =>
    Ref.modify(launches, (m) => [
      Option.getOrUndefined(HashMap.get(m, call))?.seal,
      HashMap.remove(m, call),
    ]);

  // ---------- per-review memo ----------

  /**
   * A memo table for values that stay fixed while a review is open. Each table's `(sealId, load)` runs `load` until it
   * first succeeds for that seal, then answers with that value, `undefined` included, until the review files; a failure
   * is not kept. Two loads that race keep the first to finish. Filing a review (or `close`) frees its entry in every
   * table.
   */
  const memo = <A>() =>
    Effect.sync(() => {
      const frozen = new Map<SealId, { readonly value: A }>();

      memos.add((sealId) => {
        frozen.delete(sealId);
      });

      return <E, R>(sealId: SealId, load: Effect.Effect<A, E, R>) =>
        Effect.suspend(() => {
          const kept = frozen.get(sealId);

          return kept
            ? Effect.succeed(kept.value)
            : load.pipe(
                Effect.map((value) => {
                  const raced = frozen.get(sealId);

                  if (raced) {
                    return raced.value;
                  }

                  frozen.set(sealId, { value });

                  return value;
                })
              );
        });
    });

  // ---------- live writers ----------

  /**
   * Runs `body` while the review stands still: ActiveSeal's `quiesced`. It runs as the review's next command, under the
   * seal's lock, which finishes an unfinished pair commit first. Failing to reach the review is SealUnavailable.
   */
  const quiesced = <A, E, R>(sealId: SealId, body: Effect.Effect<A, E, R>) =>
    Effect.gen(function* quiesce() {
      const caller = yield* Effect.context<Exclude<R, Scope.Scope>>();

      const held = yield* command(sealId, false, (guard) =>
        guard(
          Effect.exit(Effect.provideContext(Effect.scoped(body), caller))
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

  /** ActiveSeal's `claimed`: a command of this instance is at the seal's actor now, or a session is bound to it. */
  const claimed = (sealId: SealId) =>
    Effect.all([Ref.get(writing), base.boundSeals]).pipe(
      Effect.map(
        ([door, bound]) => HashMap.has(door, sealId) || bound.has(sealId)
      )
    );

  const sessions = Sessions.of({
    active: base.active,
    agent: base.agent,
    bind: base.bind,
    boundSeals: base.boundSeals,
    boundTo: base.boundTo,
    claimed,
    /**
     * Ends every session's work on a reported seal: running children stop, its bindings and record go, and its memo
     * entries are freed. It never waits for the review's actor, so the actor's own filing may call it.
     */
    close: Effect.fn("Sessions.close")(function* close(seal: Seal) {
      freeMemos(seal.id);
      yield* base.release(seal);
    }),
    directory: base.directory,
    info: base.info,
    interrupt: base.interrupt,
    launch,
    launchesBy,
    lingering,
    memo,
    mutate,
    notify: base.notify,
    observe,
    quiesced,
    read,
    record: base.record,
    recordedSeal: base.recordedSeal,
    sealFor: base.sealFor,
    takeOrigin,
    takeOver: base.takeOver,
  });

  yield* Deferred.succeed(ready, sessions);

  /**
   * This Location's open reviews: a review bound to one of its sessions, one sealed here (after a reload no session is
   * bound yet, wherever its repository is), and any review of its repository. Other instances' records are read quietly.
   */
  const home = Effect.gen(function* home() {
    const bound = yield* base.boundSeals;
    const repo = yield* myRepo;

    return yield* store.openSeals(
      (seal) =>
        bound.has(seal.id) ||
        seal.host === host.location.directory ||
        (repo !== undefined && seal.repo === repo)
    );
  });

  /** Brings a review's actor up without a command. */
  const adopt = (sealId: SealId) =>
    office
      .observe(sealId)
      .pipe(Stream.take(1), Stream.runDrain, Effect.withSpan("Review.adopt"));

  /** Marks a gap in the review's events: it settles its runs from the host's record once it is idle. */
  const reconcile = (sealId: SealId) =>
    office.tell(sealId, { type: "RECONCILE" as const });

  return {
    adopt,
    /** Hands the bureau when this activation loaded and the report slice's unattended filer, with the caller's services. */
    arm: <R>(
      at: number,
      autoReport: (
        sealId: SealId,
        reason: string,
        abandonedBy?: SessionId
      ) => Effect.Effect<void, unknown, R>
    ) =>
      Effect.gen(function* arm() {
        const services = yield* Effect.context<R>();

        loadedAt = at;
        yield* Ref.set(
          filer,
          Option.some<AutoReport>((sealId, reason, abandonedBy) =>
            autoReport(sealId, reason, abandonedBy).pipe(
              Effect.provideContext(services)
            )
          )
        );
      }),
    /** The Station's boot: every home open review's actor comes up, keeping its own clock and watch from now on. */
    boot: home.pipe(
      Effect.flatMap((seals) =>
        Effect.forEach(
          seals,
          (seal) =>
            adopt(seal.id).pipe(recover(`could not adopt review ${seal.id}`)),
          { discard: true }
        )
      ),
      Effect.withSpan("Review.boot")
    ),
    check: (sealId: SealId) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((at) =>
          office.ask(checks, sealId, (requestId) => ({
            at,
            requestId,
            type: "CHECK" as const,
          }))
        ),
        Effect.withSpan("Review.check")
      ),
    /**
     * The Station's gap: the host's event stream (re)started with no replay, so every review live here and every home
     * open review settles its runs from the host's records.
     */
    gap: Effect.gen(function* gap() {
      const live = yield* office.keys;
      const ids = new Set([...live, ...(yield* home).map((seal) => seal.id)]);

      yield* Effect.forEach(
        ids,
        (sealId) =>
          reconcile(sealId).pipe(
            recover(`could not reconcile review ${sealId}`)
          ),
        { discard: true }
      );
    }).pipe(Effect.withSpan("Review.gap")),
    reconcile,
    sessions,
  };
});

/**
 * The bureau's surface beyond the Sessions port: `arm` hands it when this activation loaded and the report slice's
 * unattended filer, `check` runs a review's owed unattended work (the deadline filing, settling runs, a recovery wake)
 * and resolves once it is done, `adopt` brings a review's actor up without a command, `reconcile` marks a gap in its
 * events (it settles runs from the host's record once idle), and `boot` and `gap` do both for every home review.
 * `sessions` is the live port.
 */
export class ReviewBureau extends Context.Service<
  ReviewBureau,
  Effect.Success<typeof make>
>()("directorate/ReviewBureau") {}

/** The live bureau: ReviewBureau, Sessions, and records' ActiveSeal port, all over one Review Office. */
export const bureauLayer = Layer.effect(ReviewBureau, make).pipe((layer) =>
  Layer.mergeAll(
    Layer.effect(
      Sessions,
      Effect.map(Effect.service(ReviewBureau), (b) => b.sessions)
    ),
    Layer.effect(
      ActiveSeal,
      Effect.map(Effect.service(ReviewBureau), ({ sessions }) =>
        ActiveSeal.of({
          active: sessions.active,
          claimed: sessions.claimed,
          directory: sessions.directory,
          quiesced: sessions.quiesced,
        })
      )
    )
  ).pipe(Layer.provideMerge(layer))
);
