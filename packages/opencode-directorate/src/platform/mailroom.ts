// Mailroom: one activation's supervised front for its long-lived actors (a review, a ship, a session binding). An Office
// per actor family keeps one Pump per aggregate key: the actor (created with `createEffectActor` in its own child Scope,
// never spawned as a machine child), the key's claim in the process-wide Claims table, and a FIFO permit that serves one
// command at a time. `sendAndAwait` only acknowledges a transition, so a command's answer travels through a typed reply
// Channel, a table of Deferreds kept outside the machine's context.
//
// A pumpable machine:
// 1. Tags `busy` every state that cannot admit a command now (`spec.busy`).
// 2. Gives each command event a `requestId`, and the transition that admits it records it (`spec.accepted`).
// 3. Answers an admitted command exactly once, from the effect that does its work: `channel.reply(requestId, exit)`, in
//    the same uninterruptible region as the durable write it adopts (a Channel's `reply` reaches the machine through a
//    service the actor's Layer provides; never through context).
// 4. Handles `spec.cancel(requestId)` in every busy state: it trips a cancellation latch and never leaves a committing
//    state early. The caller gets no answer after cancelling.
// 5. Optionally: adopts the out-of-band store change `spec.stale` hands back, and `spec.yielding()` before it is stopped.
// 6. Ends in a final state when its aggregate is done: the Office evicts it and releases the claim.
//
// `ask` follows the plan's four steps: freshness, admission (a busy actor is waited for and asked again, three times at
// most; a stopped one is rehydrated once), the answer raced against the actor stopping under the channel's deadline,
// then a wait for the actor to be idle again before the key's next command.
import { deadLetters, sendAndAwait, snapshots, waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import {
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Ref,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import type { AnyActorLogic, EventFromLogic, SnapshotFrom } from "xstate";

import { Claims, ClaimResultSchema } from "./claims.ts";
import type { ClaimKey } from "./claims.ts";
import { keyedLock } from "./keyed-lock.ts";

/** One command's id, unique in the process: the epoch of the activation that asked, and a count. */
export const RequestIdSchema = Schema.String.pipe(Schema.brand("RequestId"));

export type RequestId = typeof RequestIdSchema.Type;

/** How long a tool's command may take, queueing included. */
export const TOOL_DEADLINE = Duration.seconds(120);

/** How long a hook's command may take, queueing included. */
export const HOOK_DEADLINE = Duration.seconds(10);

/**
 * How long closing an activation waits for its commands in flight to drain and its actors to stop. It caps the closer's
 * wait, not ownership: a writer still committing past it keeps its claim (and this server its lease) until it stops.
 */
export const CLOSE_DEADLINE = Duration.seconds(30);

/** How often a command is offered to an actor that is busy each time it arrives. */
const ADMISSIONS = 3;

/** How often a command is moved to a fresh Pump after the one it queued on was evicted before it ran. */
const REQUEUES = 3;

/** No answer within the channel's deadline: the command was cancelled. */
export class AskTimedOut extends Schema.TaggedError<
  AskTimedOut,
  { readonly brand: unique symbol }
>()("AskTimedOut", { key: Schema.String, requestId: RequestIdSchema }) {
  override get message() {
    return `${this.key} did not answer in time; the command was cancelled. Try again.`;
  }
}

/** The actor ignored the command in a state that could take one, or stayed busy each time it was offered. */
export class NotAdmitted extends Schema.TaggedError<
  NotAdmitted,
  { readonly brand: unique symbol }
>()("NotAdmitted", { key: Schema.String, requestId: RequestIdSchema }) {
  override get message() {
    return `${this.key} could not take this command now. Try again.`;
  }
}

/** The actor stopped after admitting the command and before answering: whether its work committed is on disk. */
export class WriterStopped extends Schema.TaggedError<
  WriterStopped,
  { readonly brand: unique symbol }
>()("WriterStopped", { key: Schema.String }) {
  override get message() {
    return `${this.key} stopped before answering. Read its state again before retrying.`;
  }
}

/** The activation is closing: it takes no new commands. */
export class MailroomClosed extends Schema.TaggedError<
  MailroomClosed,
  { readonly brand: unique symbol }
>()("MailroomClosed", { key: Schema.String }) {
  override get message() {
    return `The Directorate is reloading; ${this.key} takes no commands until it is back. Try again.`;
  }
}

/** Another activation kept the claim through every handover. */
export class ClaimContested extends Schema.TaggedError<
  ClaimContested,
  { readonly brand: unique symbol }
>()("ClaimContested", { holder: Schema.String, key: Schema.String }) {
  override get message() {
    return `${this.key} is held by another Directorate instance (${this.holder}) that did not hand it over. Try again.`;
  }
}

/** What the Mailroom itself may fail an `ask`, `tell`, or `observe` with, besides hydrating and the answer's own error. */
export type MailroomError =
  | AskTimedOut
  | NotAdmitted
  | WriterStopped
  | MailroomClosed
  | ClaimContested;

/** The Pump a command queued on was evicted before the command reached its actor: move it to a fresh one. */
class Requeue extends Schema.TaggedError<
  Requeue,
  { readonly brand: unique symbol }
>()("Requeue", {}) {}

/** The Pump's actor stopped before the command reached it: rehydrate the key and offer the command again. */
class Rehydrate extends Schema.TaggedError<
  Rehydrate,
  { readonly brand: unique symbol }
>()("Rehydrate", {}) {}

/** Where every module copy in the process records its Mailrooms' telemetry; the version names the shape. */
const INSPECT = Symbol.for("@rc312/opencode-directorate/inspect@1");

/**
 * The process's Mailroom telemetry, plain data and thunks only: how many events any activation's actors could not
 * deliver, and each open activation's synchronous quiescence probe, by epoch.
 */
const freshInspection = () => ({
  deadLetters: 0,
  layout: 1,
  settled: new Map<string, () => boolean>(),
});

type Inspection = ReturnType<typeof freshInspection>;

const isInspection = (u: unknown): u is Inspection =>
  Predicate.hasProperty(u, "layout") && u.layout === 1;

/** The process's telemetry, installed by the first copy that asks: fixed on `globalThis`, never replaced. */
export const inspection = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, INSPECT)?.value;

  if (isInspection(found)) {
    return found;
  }

  const made = freshInspection();
  Object.defineProperty(globalThis, INSPECT, { value: made });

  return made;
};

/** A typed reply table: who waits for which command's answer, and how long a command may take. */
const channelOf = <A, E>(deadline: Duration.Input) => {
  /** Each answer is held as an Exit, so the Mailroom's own failures never mix with the command's. */
  const waiting = new Map<RequestId, Deferred.Deferred<Exit.Exit<A, E>>>();

  return {
    deadline,
    /** Stops waiting for `requestId`'s answer. */
    forget: (requestId: RequestId) =>
      Effect.sync(() => {
        waiting.delete(requestId);
      }),
    /** Waits for `requestId`'s answer from now on. */
    open: (requestId: RequestId) =>
      Effect.tap(Deferred.make<Exit.Exit<A, E>>(), (reply) =>
        Effect.sync(() => {
          waiting.set(requestId, reply);
        })
      ),
    /**
     * Answers `requestId`: true if its caller still waits. Called once by the effect doing the command's work, in the
     * same uninterruptible region as the write it adopts; an answer after a timeout or cancel is dropped.
     */
    reply: (requestId: RequestId, exit: Exit.Exit<A, E>) =>
      Effect.suspend(() => {
        const reply = waiting.get(requestId);

        return reply ? Deferred.succeed(reply, exit) : Effect.succeed(false);
      }),
  };
};

/** A reply channel: the answers of one kind of command, typed `A` on success and `E` on failure. */
export type Channel<A, E> = ReturnType<typeof channelOf<A, E>>;

/**
 * A key's live actor: its claim, the token it holds the claim with, the Scope it runs in, its FIFO permit, `ended` once
 * the actor reached a final state or stopped (set as it settles), and `stopped`, done once an eviction has stopped the
 * actor and released the claim.
 */
const pumpOf = <TLogic extends AnyActorLogic, K>(
  key: K,
  claim: ClaimKey,
  holder: string,
  actor: EffectActor<TLogic>,
  scope: Scope.Closeable
) => ({
  actor,
  claim,
  closed: false,
  ended: false,
  holder,
  key,
  permit: Semaphore.makeUnsafe(1),
  scope,
  stopped: Deferred.makeUnsafe<true>(),
});

const make = Effect.gen(function* make() {
  const claims = yield* Claims;
  const context = yield* Effect.context<never>();
  const run = Effect.runPromiseWith(context);
  /** This activation's fencing token: claims it holds name it, and closing fences it. */
  const epoch = crypto.randomUUID();
  /** Every Pump's scope forks from here, outside the Layer's scope, so closing drains before anything stops. */
  const root = yield* Scope.make();
  /** Closed only once every writer of this activation has stopped: what must outlive them (the server lease) forks here. */
  const afterDrain = yield* Scope.make();
  const lasting: Scope.Scope = afterDrain;
  /** Set as the activation is fenced: no new command and no new claim from now on. */
  let fenced = false;
  const deadLetterCount = yield* Ref.make(0);
  /** Each Office's drain, run on close and when the activation stands down. */
  const drains: Effect.Effect<void>[] = [];
  /** Synchronous probes, each true while its source is quiet: every Office's actors, and any `watch`ed source. */
  const quiet: (() => boolean)[] = [];
  /** Commands and events asked or told and not yet finished, queueing included. */
  let inflight = 0;
  /** While true, the activation stands down: no actor starts, and none runs. */
  let suspended = false;
  /** What stops on close before the fence: the sources of new work, such as the event tap. */
  const closers: Effect.Effect<void>[] = [];

  let count = 0;

  const settledUnsafe = () => inflight === 0 && quiet.every((probe) => probe());

  /** Whether the activation takes no new command now: it is fenced, or it stands down. */
  const refusing = () => fenced || suspended;

  inspection().settled.set(epoch, settledUnsafe);

  /** Counts `effect` as in flight while it runs. */
  const counted = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        inflight += 1;
      }),
      () => effect,
      () =>
        Effect.sync(() => {
          inflight -= 1;
        })
    );

  const nextId = () => `${epoch}:${(count += 1)}`;

  /**
   * An Office for one actor family: one Pump per key, created on demand by `spec.hydrate` in a child Scope, after its
   * claim. The hydrate's services are those of the caller building the Office.
   */
  const office = <TLogic extends AnyActorLogic, K, HE, HR>(spec: {
    /** The key's claim in the Claims table: `reviewClaim`, `shipClaim`, or `bindingClaim`. */
    readonly claim: (key: K) => ClaimKey;
    /** Creates the key's actor with `createEffectActor`; the Scope it runs in is the Pump's. */
    readonly hydrate: (
      key: K
    ) => Effect.Effect<EffectActor<TLogic>, HE, HR | Scope.Scope>;
    /** Whether the actor is in a state that cannot admit a command now (its `busy` tag). */
    readonly busy: (snapshot: SnapshotFrom<TLogic>) => boolean;
    /** The request id the actor admitted last (its `accepted` context field). */
    readonly accepted: (
      snapshot: SnapshotFrom<TLogic>
    ) => RequestId | undefined;
    /** The family's cooperative cancel event for `requestId`. */
    readonly cancel: (requestId: RequestId) => EventFromLogic<TLogic>;
    /** The event that adopts an out-of-band change to the key's stored record, if its version moved since the actor's. */
    readonly stale?: (
      key: K,
      snapshot: SnapshotFrom<TLogic>
    ) => Effect.Effect<Option.Option<EventFromLogic<TLogic>>>;
    /** The event the actor hears before it is stopped to hand its key over. */
    readonly yielding?: () => EventFromLogic<TLogic>;
  }) =>
    Effect.gen(function* opened() {
      const services = yield* Effect.context<Exclude<HR, Scope.Scope>>();
      const locks = yield* keyedLock;

      type Pump = ReturnType<typeof pumpOf<TLogic, K>>;

      const pumps = new Map<ClaimKey, Pump>();

      /**
       * The hydrations in flight, each done once it registered its Pump or gave its claim back. One is counted before it
       * claims, so a drain that waits for them leaves no claim of this activation behind it.
       */
      const hydrating = new Set<Deferred.Deferred<true>>();

      /**
       * Stops the Pump's actor, joining any commit it runs, then releases its claim; a second eviction waits for the
       * first. The Pump stays listed until then, so no new actor for its key starts before this one has stopped.
       */
      const evict = (pump: Pump) =>
        Effect.suspend(() => {
          if (pump.closed) {
            return Deferred.await(pump.stopped);
          }

          pump.closed = true;

          return Scope.close(pump.scope, Exit.void).pipe(
            Effect.andThen(claims.release(pump.claim, pump.holder)),
            Effect.andThen(
              Effect.sync(() => {
                if (pumps.get(pump.claim) === pump) {
                  pumps.delete(pump.claim);
                }
              })
            ),
            Effect.ensuring(Deferred.succeed(pump.stopped, true)),
            Effect.uninterruptible
          );
        });

      // Quiet while no actor of this family is in a state that cannot take a command.
      quiet.push(() =>
        [...pumps.values()].every(
          (pump) => pump.closed || !spec.busy(pump.actor.getSnapshot())
        )
      );

      // Closing drains every Pump (its command in flight ends, then its actor stops) and waits for every hydration in
      // flight, which registers nothing once the activation refuses commands and gives its claim back instead.
      drains.push(
        Effect.suspend(() =>
          Effect.all(
            [
              Effect.forEach(
                [...pumps.values()],
                (pump) => pump.permit.withPermit(evict(pump)),
                { concurrency: "unbounded", discard: true }
              ),
              Effect.forEach([...hydrating], Deferred.await, {
                concurrency: "unbounded",
                discard: true,
              }),
            ],
            { concurrency: "unbounded", discard: true }
          )
        )
      );

      /**
       * Hands the key over to another activation: a hydration in flight for it finishes first (it holds the key's
       * permit), then the command in flight ends, then the actor stops and its claim goes. A holder with no Pump by then
       * has no writer, and gives its claim back if it still has it.
       */
      const stepDown = (claim: ClaimKey, holder: string) =>
        locks.withPermit(
          claim,
          Effect.suspend(() => {
            const pump = pumps.get(claim);

            if (!pump || pump.holder !== holder) {
              return claims.release(claim, holder).pipe(Effect.asVoid);
            }

            return pump.permit.withPermit(
              Effect.suspend(() => {
                const { yielding } = spec;

                return (
                  yielding && !pump.closed
                    ? sendAndAwait(pump.actor, yielding()).pipe(Effect.ignore)
                    : Effect.void
                ).pipe(Effect.andThen(evict(pump)));
              })
            );
          })
        );

      /** Claims the key, asking another holder to step down first if it must. */
      const claimed = Effect.fnUntraced(function* claimed(
        claim: ClaimKey,
        holder: string
      ) {
        const thunk = () => run(stepDown(claim, holder));

        for (let tries = 0; tries < ADMISSIONS; tries += 1) {
          const result = yield* claims.claim(claim, holder, epoch, thunk);

          if (ClaimResultSchema.guards.Granted(result)) {
            return;
          }

          if (ClaimResultSchema.guards.Fenced(result)) {
            return yield* new MailroomClosed({ key: claim });
          }

          yield* claims.yield(claim);
        }

        return yield* new ClaimContested({
          holder: (yield* claims.holderOf(claim))?.holder ?? "",
          key: claim,
        });
      });

      /** Counts a hydration in flight, unless the activation refuses commands now. */
      const begin = Effect.sync(() => {
        if (refusing()) {
          return Option.none<Deferred.Deferred<true>>();
        }

        const done = Deferred.makeUnsafe<true>();
        hydrating.add(done);

        return Option.some(done);
      });

      /** Ends a hydration's count. */
      const end = (done: Deferred.Deferred<true>) =>
        Effect.suspend(() => {
          hydrating.delete(done);

          return Deferred.succeed(done, true);
        });

      /**
       * Claims the key and creates its actor in a fresh Scope. A writer is registered only while the activation takes
       * commands and the claim is still this holder's; otherwise its Scope closes and the claim goes back.
       */
      const hydrate = (key: K, claim: ClaimKey) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* claimAndHydrate() {
            const holder = nextId();
            yield* restore(claimed(claim, holder));
            const scope = yield* Scope.fork(root, "sequential");

            const giveBack = Scope.close(scope, Exit.void).pipe(
              Effect.andThen(claims.release(claim, holder))
            );

            const actor = yield* restore(
              spec
                .hydrate(key)
                .pipe(
                  Effect.provideService(Scope.Scope, scope),
                  Effect.provideContext(services)
                )
            ).pipe(Effect.onError(() => giveBack));

            const kept = yield* claims.holderOf(claim);

            if (refusing()) {
              yield* giveBack;

              return yield* new MailroomClosed({ key: claim });
            }

            if (kept?.holder !== holder) {
              yield* giveBack;

              return yield* new ClaimContested({
                holder: kept?.holder ?? "",
                key: claim,
              });
            }

            const pump = pumpOf(key, claim, holder, actor, scope);
            pumps.set(claim, pump);

            // Settling notifies observers synchronously, so a stopped actor is never offered another event.
            const settled = () => {
              pump.ended = true;
            };

            const watching = actor.subscribe({
              complete: settled,
              error: settled,
            });

            yield* Scope.addFinalizer(
              scope,
              Effect.sync(() => watching.unsubscribe())
            );

            // Undeliverable events are a protocol bug: each is counted and logged.
            yield* deadLetters(actor).pipe(
              Stream.runForEach((rejection) =>
                Ref.update(deadLetterCount, (n) => n + 1).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      inspection().deadLetters += 1;
                    })
                  ),
                  Effect.andThen(
                    Effect.logWarning(
                      `[directorate] ${claim}: dead letter ${rejection.event.type} (${rejection.reason})`
                    )
                  )
                )
              ),
              Effect.forkIn(scope)
            );

            // An actor that reaches a final state, or stops, leaves its Pump and its claim.
            yield* snapshots(actor).pipe(
              Stream.runDrain,
              Effect.andThen(evict(pump)),
              Effect.forkIn(root)
            );

            return pump;
          })
        );

      /** The key's live Pump, hydrating it under its claim if there is none. */
      const pumpFor = (key: K) => {
        const claim = spec.claim(key);

        return locks.withPermit(
          claim,
          Effect.gen(function* hydrated() {
            if (refusing()) {
              return yield* new MailroomClosed({ key: claim });
            }

            const live = pumps.get(claim);

            if (live && !live.closed) {
              return live;
            }

            if (live) {
              yield* Deferred.await(live.stopped);
            }

            const slot = yield* begin;

            if (Option.isNone(slot)) {
              return yield* new MailroomClosed({ key: claim });
            }

            return yield* hydrate(key, claim).pipe(
              Effect.ensuring(end(slot.value))
            );
          })
        );
      };

      /** Waits until the actor can take a command; a stopped actor ends the wait. */
      const idle = (pump: Pump) =>
        waitFor(pump.actor, (snapshot) => !spec.busy(snapshot)).pipe(
          Effect.catchTag("ActorStoppedError", () => Effect.void),
          Effect.asVoid
        );

      /** Adopts an out-of-band change to the stored record before the command runs. */
      const fresh = (pump: Pump, requestId: RequestId) =>
        Effect.gen(function* adopt() {
          const changed = spec.stale
            ? yield* spec.stale(pump.key, pump.actor.getSnapshot())
            : Option.none();

          if (Option.isSome(changed)) {
            yield* sendAndAwait(pump.actor, changed.value).pipe(
              Effect.catchTags({
                ActorStoppedError: () => Effect.fail(new Rehydrate({})),
                EventRejectedError: () =>
                  Effect.fail(new NotAdmitted({ key: pump.claim, requestId })),
              })
            );
            yield* idle(pump);
          }
        });

      /** Offers the command until the actor admits it: a busy actor is waited for and asked again. */
      const admit = Effect.fnUntraced(function* admit(
        pump: Pump,
        requestId: RequestId,
        event: () => EventFromLogic<TLogic>,
        restore: <A, E, R>(
          effect: Effect.Effect<A, E, R>
        ) => Effect.Effect<A, E, R>
      ) {
        for (let tries = 0; tries < ADMISSIONS; tries += 1) {
          // Never interrupted halfway: an interrupted `sendAndAwait` leaves its event delivered.
          const snapshot = yield* sendAndAwait(pump.actor, event()).pipe(
            Effect.catchTags({
              // Stopping fails every receipt, even one for an event the actor took first: its snapshot tells.
              ActorStoppedError: () =>
                spec.accepted(pump.actor.getSnapshot()) === requestId
                  ? Effect.succeed(pump.actor.getSnapshot())
                  : Effect.fail(new Rehydrate({})),
              EventRejectedError: () =>
                Effect.fail(new NotAdmitted({ key: pump.claim, requestId })),
            })
          );

          if (spec.accepted(snapshot) === requestId) {
            return;
          }

          if (!spec.busy(snapshot)) {
            break;
          }

          yield* restore(idle(pump));
        }

        return yield* new NotAdmitted({ key: pump.claim, requestId });
      });

      /** The command's answer, or WriterStopped if the actor stops without giving one. */
      const answer = <A>(pump: Pump, reply: Deferred.Deferred<A>) =>
        Effect.raceFirst(
          Deferred.await(reply),
          waitFor(pump.actor, () => false).pipe(
            Effect.catchTag("ActorStoppedError", () => Effect.void),
            Effect.andThen(Deferred.isDone(reply)),
            Effect.flatMap((answered) =>
              answered
                ? Deferred.await(reply)
                : Effect.fail(new WriterStopped({ key: pump.claim }))
            )
          )
        );

      /** One command on its key's Pump: steps 1–4. */
      const served = <A>(
        pump: Pump,
        requestId: RequestId,
        reply: Deferred.Deferred<A>,
        event: () => EventFromLogic<TLogic>
      ) =>
        pump.permit.withPermit(
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* serve() {
              if (pump.closed) {
                return yield* new Requeue({});
              }

              if (pump.ended) {
                return yield* new Rehydrate({});
              }

              yield* restore(fresh(pump, requestId));
              yield* admit(pump, requestId, event, restore);

              return yield* restore(answer(pump, reply)).pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    if (!pump.closed) {
                      pump.actor.send(spec.cancel(requestId));
                    }
                  })
                ),
                Effect.ensuring(
                  idle(pump).pipe(Effect.timeoutOption(CLOSE_DEADLINE))
                )
              );
            })
          )
        );

      /**
       * Runs `body` on the key's Pump: a Pump evicted before the command reached its actor is replaced, and an actor that
       * stopped before admitting it is rehydrated once (after its eviction joined any commit it was running).
       */
      const onPump = <A>(
        key: K,
        body: (
          pump: Pump
        ) => Effect.Effect<A, MailroomError | Requeue | Rehydrate>
      ) => {
        const attempt = (
          requeues: number,
          rehydrates: number
        ): Effect.Effect<A, HE | MailroomError> =>
          pumpFor(key).pipe(
            Effect.flatMap((pump) =>
              body(pump).pipe(
                Effect.catchTags({
                  Rehydrate: () =>
                    rehydrates > 0
                      ? evict(pump).pipe(
                          Effect.andThen(attempt(requeues, rehydrates - 1))
                        )
                      : Effect.fail(new WriterStopped({ key: pump.claim })),
                  Requeue: () =>
                    requeues > 0
                      ? attempt(requeues - 1, rehydrates)
                      : Effect.fail(new WriterStopped({ key: pump.claim })),
                })
              )
            )
          );

        return counted(attempt(REQUEUES, 1));
      };

      return {
        /**
         * Sends the command `event(requestId)` to the key's actor and waits for its answer on `channel`, FIFO with the
         * key's other commands, within the channel's deadline (queueing included). Interrupting the caller sends the
         * family's cancel; a commit in flight still finishes before the key's next command.
         */
        ask: <A, E>(
          channel: Channel<A, E>,
          key: K,
          event: (requestId: RequestId) => EventFromLogic<TLogic>
        ) => {
          const requestId = RequestIdSchema.make(nextId());

          return channel.open(requestId).pipe(
            Effect.flatMap((reply) =>
              onPump(key, (pump) =>
                served(pump, requestId, reply, () => event(requestId))
              )
            ),
            Effect.flatten,
            Effect.timeoutOrElse({
              duration: channel.deadline,
              orElse: () =>
                Effect.fail(
                  new AskTimedOut({ key: spec.claim(key), requestId })
                ),
            }),
            Effect.ensuring(channel.forget(requestId))
          );
        },
        /** Stops the key's actor here, if it runs, and releases its claim. */
        evict: (key: K) =>
          Effect.suspend(() => {
            const pump = pumps.get(spec.claim(key));

            return pump ? pump.permit.withPermit(evict(pump)) : Effect.void;
          }),
        /** The keys whose actors run in this activation now. */
        keys: Effect.sync(() =>
          [...pumps.values()].flatMap((pump) => (pump.closed ? [] : [pump.key]))
        ),
        /** A live Stream of the key's actor's snapshots, hydrating it if it does not run; it ends when the actor stops. */
        observe: (key: K) =>
          Stream.unwrap(
            pumpFor(key).pipe(Effect.map((pump) => snapshots(pump.actor)))
          ),
        /** The committed snapshot of the key's actor, if it runs in this activation; none otherwise. Never hydrates. */
        peek: (key: K) =>
          Effect.sync(() =>
            Option.fromNullishOr(pumps.get(spec.claim(key))).pipe(
              Option.filter((pump) => !pump.closed),
              Option.map((pump) => pump.actor.getSnapshot())
            )
          ),
        /** Sends `event` to the key's actor, FIFO with its commands, without waiting for any answer. */
        tell: (key: K, event: EventFromLogic<TLogic>) =>
          onPump(key, (pump) =>
            pump.permit.withPermit(
              Effect.gen(function* told() {
                if (pump.closed) {
                  return yield* new Requeue({});
                }

                if (pump.ended) {
                  return yield* new Rehydrate({});
                }

                // A rejected event is counted as a dead letter; a stop after delivery leaves the event delivered.
                yield* sendAndAwait(pump.actor, event).pipe(
                  Effect.catchTags({
                    ActorStoppedError: () => Effect.void,
                    EventRejectedError: () => Effect.void,
                  })
                );
              })
            )
          ),
      };
    });

  /** No new commands and no new claims from now on; the actors running keep running until the drain. */
  const fence = Effect.sync(() => {
    fenced = true;
  }).pipe(Effect.andThen(claims.fence(epoch)));

  /** Every Office's Pumps drain, each command in flight ending before its actor stops and its claim goes. */
  const drainAll = Effect.suspend(() =>
    Effect.all(drains, { concurrency: "unbounded", discard: true })
  );

  // Closing: the sources of new work stop, no new commands from now on, and each Pump's command in flight finishes, then
  // its actor stops and releases its claim. The closer waits at most 30 seconds; a writer still committing then finishes
  // in the background, keeping its claim, so no other activation can hydrate a second writer before it stops. Only once
  // every writer has stopped does `afterDrain` close, and with it the server lease.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* close() {
      yield* Effect.all(closers, { concurrency: "unbounded", discard: true });
      yield* fence;

      const drained = yield* drainAll.pipe(
        Effect.andThen(Scope.close(root, Exit.void)),
        // Nothing of this epoch runs now: whatever it still holds, it holds by mistake.
        Effect.andThen(claims.releaseAll(epoch)),
        Effect.andThen(
          Effect.sync(() => {
            inspection().settled.delete(epoch);
          })
        ),
        Effect.ensuring(Scope.close(afterDrain, Exit.void)),
        Effect.uninterruptible,
        Effect.forkDetach
      );

      const finished = yield* Fiber.join(drained).pipe(
        Effect.timeoutOption(CLOSE_DEADLINE)
      );

      if (Option.isNone(finished)) {
        yield* Effect.logWarning(
          "[directorate] closing the mailroom took longer than 30 seconds; its writers finish in the background and keep their claims until they stop"
        );
      }
    })
  );

  return {
    /**
     * A scope that closes only once every writer of this activation has stopped, after closing has drained them, even
     * past the close's 30-second cap. What must outlive the writers, such as the server lease, forks from here.
     */
    afterDrain: lasting,
    /** Stops a source of new work on close, first: before new commands are fenced and any actor drains. */
    beforeClose: (effect: Effect.Effect<void>) =>
      Effect.sync(() => {
        closers.push(effect);
      }),
    /** A reply channel for one kind of command, whose `ask` waits at most `deadline` (TOOL_DEADLINE by default). */
    channel: <A, E>(deadline: Duration.Input = TOOL_DEADLINE) =>
      Effect.sync(() => channelOf<A, E>(deadline)),
    /** How many events this activation's actors could not deliver: zero unless a machine has a protocol bug. */
    deadLetters: Ref.get(deadLetterCount),
    epoch,
    /** Fences the activation now, ahead of closing: no new command or claim; the actors running drain on close. */
    fence,
    office,
    /** Resumes an activation that stood down: actors start on demand again. */
    resume: Effect.sync(() => {
      suspended = false;
    }),
    /** Whether the activation is quiet now: nothing asked or told in flight, and no actor in a busy state. */
    settled: Effect.sync(settledUnsafe),
    /**
     * Stands the activation down at once (the server lost its lease): no actor starts from now on, and every running
     * one stops (a commit in flight finishes first) and releases its claim. `resume` lifts it.
     */
    suspend: Effect.sync(() => {
      suspended = true;
    }).pipe(Effect.andThen(drainAll)),
    /** Counts a source of work beside the actors: the activation is settled only while `probe` is true. */
    watch: (probe: () => boolean) =>
      Effect.sync(() => {
        quiet.push(probe);
      }),
  };
});

export class Mailroom extends Context.Service<
  Mailroom,
  Effect.Success<typeof make>
>()("directorate/Mailroom") {
  /** One Mailroom per activation: closing its scope fences, drains, and releases this activation's claims. */
  static readonly layer = Layer.effect(Mailroom, make);
}
