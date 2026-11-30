// Mailroom: one activation's supervised front for its long-lived actors (a review, a ship, a session binding). An Office
// per actor family keeps one Pump per aggregate key, and a Pump is itself a small machine hosted by `createEffectActor`:
// it claims the key in the process-wide Claims table, hydrates the aggregate's actor in a Scope of its own (never spawned
// as a machine child), serves the key's commands one at a time from a FIFO, and on a handover, an eviction, a drain, or
// the actor's own end, tells the actor it is being stopped, closes its Scope (joining any commit), and only then
// releases the claim. `sendAndAwait` only acknowledges a transition, so a command's answer travels through a typed reply
// Channel, a table of Deferreds kept outside any machine's context; each command's body and its caller's Deferred wait
// on the Pump's desk, keyed by the request id its context queues.
//
//   claiming ⇄ (asking, waiting) ──granted──▶ hydrating ──▶ live ( idle ⇄ serving: fresh → offering ⇄ waiting
//      │ fenced / contested / closed           │ failed       │      → answering → settling )
//      ▼                                       ▼              ▼ a StepDown or Close reaches the queue's head
//   stopping ──▶ stopped                    stopping       yielding (the actor hears `yielding()` and flushes)
//                                                             ▼
//                                                          stopping (its Scope closes, then the claim is released)
//
// The activation itself is a second small machine: open ⇄ standing down → suspended (the server lost its lease), and
// fenced → drained as it closes. It is the one answer to "does this activation take commands"; the Station commands it.
//
// A pumpable machine:
// 1. Tags `busy` every state that cannot admit a command now (`spec.busy`).
// 2. Gives each command event a `requestId`, and the transition that admits it records it (`spec.accepted`).
// 3. Answers an admitted command exactly once, from the effect that does its work: `channel.reply(requestId, exit)`, in
//    the same uninterruptible region as the durable write it adopts (a Channel's `reply` reaches the machine through a
//    service the actor's Layer provides; never through context).
// 4. Handles `spec.cancel(requestId)` in every busy state: it trips a cancellation latch and never leaves a committing
//    state early. The caller gets no answer after cancelling.
// 5. Optionally: adopts the out-of-band store change `spec.stale` hands back, and `spec.yielding()` before it is stopped
//    (a handover, an eviction, or the activation draining or standing down), finishing what it queued within 10 seconds.
// 6. Ends in a final state when its aggregate is done: its Pump stops it and releases the claim.
//
// `ask` follows the plan's four steps: freshness, admission (a busy actor is waited for and asked again, three times at
// most; a stopped one is rehydrated once), the answer raced against the actor stopping under the channel's deadline,
// then, on the Pump and not on the caller, a wait for the actor to be idle again before the key's next command.
import {
  createEffectActor,
  createEffectLogic,
  deadLetters,
  sendAndAwait,
  setupEffect,
  snapshots,
  waitFor,
} from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Match,
  Option,
  Predicate,
  Ref,
  Schema,
  Scope,
  Stream,
} from "effect";
import type { AnyActorLogic, EventFromLogic, SnapshotFrom } from "xstate";

import {
  Claims,
  ClaimFamilySchema,
  ClaimKeySchema,
  ClaimResultSchema,
  familyOf,
} from "./claims.ts";
import type { ClaimKey } from "./claims.ts";
import { keyedLock } from "./keyed-lock.ts";

/** One command's id, unique in the process: the epoch of the activation that asked, and a count. */
export const RequestIdSchema = Schema.String.pipe(Schema.brand("RequestId"));

export type RequestId = typeof RequestIdSchema.Type;

/** How long a tool's command may take, queueing included. */
export const TOOL_DEADLINE = Duration.seconds(120);

/** How long a hook's command may take, queueing included; and how long a whole hook may take, everything it waits on. */
export const HOOK_DEADLINE = Duration.seconds(10);

/**
 * When the hook running on this fiber must have answered, in epoch milliseconds: HOOK_DEADLINE after it began. None
 * outside a hook.
 */
const HookDeadline = Context.Reference<Option.Option<number>>(
  "directorate/HookDeadline",
  { defaultValue: () => Option.none() }
);

/** A wait on a hook path that its hook's deadline cut short: the hook goes on with its safe outcome instead. */
export class HookDeadlinePassed extends Schema.TaggedError<
  HookDeadlinePassed,
  { readonly brand: unique symbol }
>()("HookDeadlinePassed", { waited: Schema.String }) {
  override get message() {
    return `${this.waited} did not answer within the hook's ${Duration.format(HOOK_DEADLINE)}`;
  }
}

/**
 * Runs `effect` as a hook: everything it waits on through `beforeHookDeadline` shares one deadline, HOOK_DEADLINE from
 * now, or the deadline of the hook it already runs in.
 */
export const asHook = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* hook() {
    if (Option.isSome(yield* HookDeadline)) {
      return yield* effect;
    }

    const now = yield* Clock.currentTimeMillis;

    return yield* effect.pipe(
      Effect.provideService(
        HookDeadline,
        Option.some(now + Duration.toMillis(HOOK_DEADLINE))
      )
    );
  });

/**
 * A wait on a hook path, `waited` naming it: `effect`, or HookDeadlinePassed once the running hook's deadline passes
 * first (HOOK_DEADLINE from now outside a hook). A wait that starts with no time left fails at once, without running.
 */
export const beforeHookDeadline =
  (waited: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* bounded() {
      const deadline = yield* HookDeadline;
      const now = yield* Clock.currentTimeMillis;

      const left = Option.match(deadline, {
        onNone: () => Duration.toMillis(HOOK_DEADLINE),
        onSome: (at) => Math.max(0, at - now),
      });

      const done =
        left > 0
          ? yield* effect.pipe(Effect.timeoutOption(Duration.millis(left)))
          : Option.none<A>();

      return Option.isSome(done)
        ? done.value
        : yield* new HookDeadlinePassed({ waited });
    });

/**
 * A hook's safe side when the deadline cut a wait short: the cut is logged as a warning saying what the hook does
 * instead (`instead`), and the hook goes on with `outcome`.
 */
export const pastHookDeadline =
  <B>(outcome: B, instead: string) =>
  <A, E, R>(self: Effect.Effect<A, E | HookDeadlinePassed, R>) =>
    self.pipe(
      Effect.catchIf(Schema.is(HookDeadlinePassed), (cut) =>
        Effect.logWarning(`[directorate] ${cut.message}: ${instead}`).pipe(
          Effect.as(outcome)
        )
      )
    );

/**
 * How long closing an activation waits for its commands in flight to drain and its actors to stop. It caps the closer's
 * wait, not ownership: a writer still committing past it keeps its claim (and this server its lease) until it stops.
 * It caps every other waiter on a writer's stop the same way: an asker waiting for a holder to step down, and the
 * Station waiting for the activation to stand down.
 */
export const CLOSE_DEADLINE = Duration.seconds(30);

/** How long an actor told it is being stopped (`yielding()`) may take to finish what it queued before its Scope closes. */
export const FLUSH_DEADLINE = Duration.seconds(10);

/** How often a command is offered to an actor that is busy each time it arrives. */
const ADMISSIONS = 3;

/** How often a command is moved to a fresh Pump after the one it queued on stopped before it ran. */
const REQUEUES = 3;

/** How a caller finds out what a command it gave up on did, by the family of its key. */
const READ_AGAIN = Schema.Record(ClaimFamilySchema, Schema.String).make({
  binding:
    "the session may hold a new review now: check with directorate_wait before starting another",
  review:
    "read the review again (directorate_wait or directorate_ledger_list) before retrying",
  ship: "run /directorate-ship status before retrying",
});

/**
 * No answer within the channel's deadline. The command was asked to stop before its commit, but one already committing
 * finishes: it may still complete.
 */
export class AskTimedOut extends Schema.TaggedError<
  AskTimedOut,
  { readonly brand: unique symbol }
>()("AskTimedOut", { key: Schema.String, requestId: RequestIdSchema }) {
  override get message() {
    const family = familyOf(this.key);

    return `${this.key} did not answer in time. The command was asked to stop, but it may still complete: ${Option.match(
      family,
      {
        onNone: () => "read its state again before retrying",
        onSome: (named) => READ_AGAIN[named],
      }
    )}.`;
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

/** The activation is closing, or stands down: it takes no new commands. */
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

// ---------- the Pump machine ----------

/** What a queued entry asks of the actor: a command awaiting its answer, an event told, or only that it runs. */
const KindSchema = Schema.Literals(["ask", "tell", "watch"]);

const isTell = Schema.is(KindSchema.pick(["tell"]));

const isWatch = Schema.is(KindSchema.pick(["watch"]));

/** A command, a told event, or an observer, queued on a Pump; a command's body waits on the Pump's desk. */
class Queued extends Schema.TaggedClass<
  Queued,
  { readonly brand: unique symbol }
>()("Queued", { id: RequestIdSchema, kind: KindSchema }) {}

/** A handover another activation asked for: the Pump stops after what is queued ahead of it. */
class StepDown extends Schema.TaggedClass<
  StepDown,
  { readonly brand: unique symbol }
>()("StepDown", {}) {}

/** An eviction, or the activation draining or standing down: the Pump stops after what is queued ahead of it. */
class Close extends Schema.TaggedClass<
  Close,
  { readonly brand: unique symbol }
>()("Close", { flush: Schema.Boolean }) {}

const EntrySchema = Schema.Union([Queued, StepDown, Close]).pipe(
  Schema.toTaggedUnion("_tag")
);

type Entry = typeof EntrySchema.Type;

const isQueued = EntrySchema.isAnyOf(["Queued"]);

/** The command in hand: how often it was offered, and whether its caller gave up on it. */
const ServingSchema = Schema.Struct({
  cancelled: Schema.Boolean,
  id: RequestIdSchema,
  offers: Schema.Finite,
});

type Serving = typeof ServingSchema.Type;

/** How a queued entry ends for its caller. */
const SettledSchema = Schema.Literals([
  "answered",
  "delivered",
  "requeue",
  "rehydrate",
  "notAdmitted",
  "writerStopped",
  "failed",
  "cancelled",
]);

type Settled = typeof SettledSchema.Type;

/**
 * The entry did not run and is submitted again: on a fresh Pump when the one it queued on stopped before it ran
 * (`requeue`), or on a freshly hydrated actor when the actor stopped before it admitted it (`rehydrate`, once).
 */
const ResubmittedSchema = SettledSchema.pick(["requeue", "rehydrate"]);

const isResubmitted = Schema.is(ResubmittedSchema);

/** One attempt of `submit` ended without running its entry; `submit` retries it within that reason's budget. */
class Resubmit extends Schema.TaggedError<
  Resubmit,
  { readonly brand: unique symbol }
>()("Resubmit", { key: Schema.String, reason: ResubmittedSchema }) {}

const isResubmit = Schema.is(Resubmit);

/** What a freshness check found: nothing to adopt or adopted, the actor stopped, or the change refused. */
const FreshSchema = Schema.Literals(["ok", "stopped", "rejected"]);

const isFresh = Schema.is(FreshSchema.pick(["ok"]));

const isStoppedFresh = Schema.is(FreshSchema.pick(["stopped"]));

/** What offering a command found. */
const OfferSchema = Schema.Literals([
  "admitted",
  "told",
  "busy",
  "ignored",
  "stopped",
  "rejected",
]);

const isAdmitted = Schema.is(OfferSchema.pick(["admitted"]));

const isTold = Schema.is(OfferSchema.pick(["told"]));

const isBusy = Schema.is(OfferSchema.pick(["busy"]));

const isStoppedOffer = Schema.is(OfferSchema.pick(["stopped"]));

/** What one claim attempt found: the claim, another holder, or a refusal (fenced, or standing down). */
const AttemptSchema = Schema.Literals(["granted", "held", "refused"]);

const isGrantedAttempt = Schema.is(AttemptSchema.pick(["granted"]));

const isHeld = Schema.is(AttemptSchema.pick(["held"]));

/**
 * A Pump: its key's claim and the token it holds it with, the claim attempts so far, the FIFO of what waits (entries by
 * request id, a handover, a close), the command in hand, whether the actor it fronts has ended, and whether stopping it
 * tells it first.
 */
const PumpContextSchema = Schema.Struct({
  claim: ClaimKeySchema,
  ended: Schema.Boolean,
  flush: Schema.Boolean,
  holder: Schema.String,
  queue: Schema.Array(EntrySchema),
  serving: Schema.UndefinedOr(ServingSchema),
  tries: Schema.Finite,
});

type PumpContext = typeof PumpContextSchema.Type;

/**
 * What a Pump's effects reach outside its context: the claim, the actor it fronts and that actor's Scope, the queued
 * entries' bodies and their callers' Deferreds, and why it failed, if it did. Each Pump has its own.
 */
class PumpDesk extends Context.Service<
  PumpDesk,
  {
    readonly answer: (id: RequestId) => Effect.Effect<boolean>;
    readonly attempt: (
      holder: string
    ) => Effect.Effect<typeof AttemptSchema.Type>;
    readonly cancel: (id: RequestId) => Effect.Effect<void>;
    readonly flush: (flush: boolean) => Effect.Effect<void>;
    readonly fresh: (id: RequestId) => Effect.Effect<typeof FreshSchema.Type>;
    readonly hydrate: (holder: string) => Effect.Effect<boolean>;
    readonly idle: (capped: boolean) => Effect.Effect<void>;
    readonly offer: (id: RequestId) => Effect.Effect<typeof OfferSchema.Type>;
    readonly settle: (
      ids: readonly RequestId[],
      outcome: Settled
    ) => Effect.Effect<void>;
    readonly stop: (holder: string) => Effect.Effect<void>;
    readonly wait: (holder: string) => Effect.Effect<void>;
  }
>()("directorate/PumpDesk") {}

const IdSchema = Schema.Struct({ id: RequestIdSchema });

/** The Pump's holder token, as its context names it. */
const HolderSchema = Schema.Struct({ holder: Schema.String });

const attemptLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.attempt(input.holder)),
  schemas: { input: HolderSchema },
});

const waitLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.wait(input.holder)),
  schemas: { input: HolderSchema },
});

const hydrateLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.hydrate(input.holder)),
  schemas: { input: HolderSchema },
});

const freshLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.fresh(input.id)),
  schemas: { input: IdSchema },
});

const offerLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.offer(input.id)),
  schemas: { input: IdSchema },
});

const idleLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.idle(input.capped)),
  schemas: { input: Schema.Struct({ capped: Schema.Boolean }) },
});

const answerLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.answer(input.id)),
  schemas: { input: IdSchema },
});

const flushLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.flush(input.flush)),
  schemas: { input: Schema.Struct({ flush: Schema.Boolean }) },
});

/** Closes the actor's Scope (joining any commit), then releases the claim: always on the holder's own timeline. */
const stopLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.stop(input.holder)),
  schemas: { input: HolderSchema },
});

/** A request id nothing carries, named where the machine has no command in hand, which its states rule out. */
const NONE = RequestIdSchema.make("none");

/** The queued entries' ids. */
const queuedIds = (queue: readonly Entry[]) =>
  queue.flatMap((entry) => (isQueued(entry) ? [entry.id] : []));

/** Whether `id` waits in the queue. */
const queues = (context: PumpContext, id: RequestId) =>
  context.queue.some((entry) => isQueued(entry) && entry.id === id);

/** `context` without the queued entry `id`. */
const withoutQueued = (context: PumpContext, id: RequestId) => ({
  ...context,
  queue: context.queue.filter((entry) => !isQueued(entry) || entry.id !== id),
});

/** The command in hand. */
const servingOf = (context: PumpContext): Serving =>
  context.serving ?? { cancelled: false, id: NONE, offers: 0 };

/** The settle action's params: `ids` end as `outcome`. */
const SettleSchema = Schema.Struct({
  ids: Schema.Array(RequestIdSchema),
  outcome: SettledSchema,
});

export const pumpMachine = setupEffect({
  actions: {
    cancel: ({ id }) => PumpDesk.use((desk) => desk.cancel(id)),
    settle: ({ ids, outcome }) =>
      PumpDesk.use((desk) => desk.settle(ids, outcome)),
  },
  actors: {
    answer: answerLogic,
    attempt: attemptLogic,
    flush: flushLogic,
    fresh: freshLogic,
    hydrate: hydrateLogic,
    idle: idleLogic,
    offer: offerLogic,
    stop: stopLogic,
    wait: waitLogic,
  },
  schemas: {
    actions: {
      cancel: { params: IdSchema },
      settle: { params: SettleSchema },
    },
    context: PumpContextSchema,
    events: {
      CANCEL: IdSchema,
      CLOSE: Schema.Struct({ flush: Schema.Boolean }),
      END: Schema.Struct({}),
      ENVELOPE: Schema.Struct({ id: RequestIdSchema, kind: KindSchema }),
      STEP_DOWN: Schema.Struct({}),
    },
    input: Schema.Struct({ claim: ClaimKeySchema, holder: Schema.String }),
  },
}).createMachine({
  context: ({ input }) => ({
    claim: input.claim,
    ended: false,
    flush: true,
    holder: input.holder,
    queue: [],
    serving: undefined,
    tries: 0,
  }),
  id: "pump",
  initial: "claiming",
  // Until it is live, and while it serves, everything waits in the FIFO in the order it came: an entry, a handover, a
  // close. A caller that gives up takes its entry out of the queue; an actor that ends is noted, and stops the Pump.
  on: {
    CANCEL: ({ actions, context, event, self }, enq) => {
      if (!queues(context, event.id)) {
        return;
      }

      enq(actions.settle, { ids: [event.id], outcome: "cancelled", self });

      return { context: withoutQueued(context, event.id) };
    },
    CLOSE: ({ context, event }) => ({
      context: {
        ...context,
        queue: [...context.queue, Close.make({ flush: event.flush })],
      },
    }),
    END: ({ context }) => ({ context: { ...context, ended: true } }),
    ENVELOPE: ({ context, event }) => ({
      context: {
        ...context,
        queue: [
          ...context.queue,
          Queued.make({ id: event.id, kind: event.kind }),
        ],
      },
    }),
    STEP_DOWN: ({ context }) => ({
      context: { ...context, queue: [...context.queue, StepDown.make({})] },
    }),
  },
  states: {
    // Claims the key, asking another holder to step down between tries (three tries at most, each wait capped at 30
    // seconds). A close here stops at once, and so does the last caller giving up: nobody waits for the key any more.
    claiming: {
      initial: "asking",
      on: {
        CANCEL: ({ actions, context, event, self }, enq) => {
          if (!queues(context, event.id)) {
            return;
          }

          enq(actions.settle, { ids: [event.id], outcome: "cancelled", self });

          const rest = withoutQueued(context, event.id);

          return rest.queue.length
            ? { context: rest }
            : { context: rest, target: "#pump.stopping" };
        },
        CLOSE: { target: "#pump.stopping" },
      },
      states: {
        asking: {
          invoke: {
            input: ({ context }) => ({ holder: context.holder }),
            onDone: ({ actions, context, event, self }, enq) => {
              if (isGrantedAttempt(event.output)) {
                return { target: "#pump.hydrating" };
              }

              if (isHeld(event.output) && context.tries + 1 < ADMISSIONS) {
                return {
                  context: { ...context, tries: context.tries + 1 },
                  target: "waiting",
                };
              }

              enq(actions.settle, {
                ids: queuedIds(context.queue),
                outcome: "failed",
                self,
              });

              return {
                context: { ...context, queue: [] },
                target: "#pump.stopping",
              };
            },
            src: "attempt",
          },
        },
        // The holder's step-down: this Pump stops waiting after the close cap, and the claim stays the holder's.
        waiting: {
          invoke: {
            input: ({ context }) => ({ holder: context.holder }),
            onDone: { target: "asking" },
            onError: { target: "asking" },
            src: "wait",
          },
        },
      },
      tags: ["busy"],
    },
    // Creates the actor in the Pump's Scope. It goes live only while the activation takes commands and the claim is
    // still this holder's; otherwise its Scope closes and the claim goes back. A handover asked meanwhile waits in the
    // queue behind what came before it.
    hydrating: {
      invoke: {
        input: ({ context }) => ({ holder: context.holder }),
        onDone: ({ actions, context, event, self }, enq) => {
          if (event.output) {
            return { target: "live" };
          }

          enq(actions.settle, {
            ids: queuedIds(context.queue),
            outcome: "failed",
            self,
          });

          return { context: { ...context, queue: [] }, target: "stopping" };
        },
        onError: ({ actions, context, self }, enq) => {
          enq(actions.settle, {
            ids: queuedIds(context.queue),
            outcome: "failed",
            self,
          });

          return { context: { ...context, queue: [] }, target: "stopping" };
        },
        src: "hydrate",
      },
      tags: ["busy"],
    },
    // An observer only waits for the actor to run: it is served at once, ahead of any command.
    live: {
      entry: ({ actions, context, self }, enq) => {
        const watchers = context.queue.flatMap((entry) =>
          isQueued(entry) && isWatch(entry.kind) ? [entry.id] : []
        );

        enq(actions.settle, { ids: watchers, outcome: "delivered", self });

        return {
          context: {
            ...context,
            queue: context.queue.filter(
              (entry) => !isQueued(entry) || !isWatch(entry.kind)
            ),
          },
        };
      },
      initial: "idle",
      on: {
        ENVELOPE: ({ actions, context, event, self }, enq) => {
          if (isWatch(event.kind)) {
            enq(actions.settle, {
              ids: [event.id],
              outcome: "delivered",
              self,
            });

            return;
          }

          return {
            context: {
              ...context,
              queue: [
                ...context.queue,
                Queued.make({ id: event.id, kind: event.kind }),
              ],
            },
          };
        },
      },
      states: {
        // The queue's head decides: a command or a told event is served, an observer is told the actor runs, and a
        // handover or a close stops the Pump; an actor that ended stops it too.
        idle: {
          always: ({ actions, context, self }, enq) => {
            if (context.ended) {
              return { target: "#pump.stopping" };
            }

            const [head, ...rest] = context.queue;

            if (head === undefined) {
              return;
            }

            return EntrySchema.match(head, {
              Close: (close) => ({
                context: { ...context, flush: close.flush, queue: rest },
                target: "#pump.yielding",
              }),
              Queued: (queued) => {
                if (isWatch(queued.kind)) {
                  enq(actions.settle, {
                    ids: [queued.id],
                    outcome: "delivered",
                    self,
                  });

                  return { context: { ...context, queue: rest } };
                }

                return {
                  context: {
                    ...context,
                    queue: rest,
                    serving: { cancelled: false, id: queued.id, offers: 0 },
                  },
                  target: isTell(queued.kind)
                    ? "serving.offering"
                    : "serving.fresh",
                };
              },
              StepDown: () => ({
                context: { ...context, flush: true, queue: rest },
                target: "#pump.yielding",
              }),
            });
          },
        },
        serving: {
          initial: "fresh",
          // A caller that gives up on the entry in hand only marks it: the step running finishes first.
          on: {
            CANCEL: ({ actions, context, event, self }, enq) => {
              if (servingOf(context).id === event.id) {
                return {
                  context: {
                    ...context,
                    serving: { ...servingOf(context), cancelled: true },
                  },
                };
              }

              if (!queues(context, event.id)) {
                return;
              }

              enq(actions.settle, {
                ids: [event.id],
                outcome: "cancelled",
                self,
              });

              return { context: withoutQueued(context, event.id) };
            },
          },
          states: {
            // Admitted: the answer is raced against the actor stopping. A caller that gives up gets no answer: the
            // actor hears its family's cancel, and its commit in flight still finishes before the next command.
            answering: {
              invoke: {
                input: ({ context }) => ({ id: servingOf(context).id }),
                onDone: ({ actions, context, event, self }, enq) => {
                  const { id } = servingOf(context);

                  if (event.output) {
                    enq(actions.settle, {
                      ids: [id],
                      outcome: "answered",
                      self,
                    });

                    return { target: "settling" };
                  }

                  enq(actions.settle, {
                    ids: [id],
                    outcome: "writerStopped",
                    self,
                  });

                  return {
                    context: { ...context, serving: undefined },
                    target: "#pump.stopping",
                  };
                },
                src: "answer",
              },
              on: {
                CANCEL: ({ actions, context, event, self }, enq) => {
                  if (servingOf(context).id === event.id) {
                    enq(actions.cancel, { id: event.id, self });
                    enq(actions.settle, {
                      ids: [event.id],
                      outcome: "cancelled",
                      self,
                    });

                    return { target: "settling" };
                  }

                  if (!queues(context, event.id)) {
                    return;
                  }

                  enq(actions.settle, {
                    ids: [event.id],
                    outcome: "cancelled",
                    self,
                  });

                  return { context: withoutQueued(context, event.id) };
                },
              },
            },
            // Adopts an out-of-band change to the stored record before the command runs.
            fresh: {
              invoke: {
                input: ({ context }) => ({ id: servingOf(context).id }),
                onDone: ({ actions, context, event, self }, enq) => {
                  const serving = servingOf(context);

                  if (isFresh(event.output) && !serving.cancelled) {
                    return { target: "offering" };
                  }

                  if (isStoppedFresh(event.output)) {
                    enq(actions.settle, {
                      ids: [serving.id],
                      outcome: "rehydrate",
                      self,
                    });

                    return {
                      context: { ...context, serving: undefined },
                      target: "#pump.stopping",
                    };
                  }

                  enq(actions.settle, {
                    ids: [serving.id],
                    outcome: serving.cancelled ? "cancelled" : "notAdmitted",
                    self,
                  });

                  return {
                    context: { ...context, serving: undefined },
                    target: "#pump.live.idle",
                  };
                },
                src: "fresh",
              },
            },
            // Offers the entry once: an admitted command is answered next, a busy actor is waited for and offered it
            // again (three offers at most), and a stopped one is hydrated again for it, once.
            offering: {
              invoke: {
                input: ({ context }) => ({ id: servingOf(context).id }),
                onDone: ({ actions, context, event, self }, enq) => {
                  const serving = servingOf(context);

                  if (isAdmitted(event.output)) {
                    if (!serving.cancelled) {
                      return { target: "answering" };
                    }

                    enq(actions.cancel, { id: serving.id, self });
                    enq(actions.settle, {
                      ids: [serving.id],
                      outcome: "cancelled",
                      self,
                    });

                    return { target: "settling" };
                  }

                  if (isStoppedOffer(event.output)) {
                    enq(actions.settle, {
                      ids: [serving.id],
                      outcome: "rehydrate",
                      self,
                    });

                    return {
                      context: { ...context, serving: undefined },
                      target: "#pump.stopping",
                    };
                  }

                  if (
                    isBusy(event.output) &&
                    !serving.cancelled &&
                    serving.offers + 1 < ADMISSIONS
                  ) {
                    return {
                      context: {
                        ...context,
                        serving: { ...serving, offers: serving.offers + 1 },
                      },
                      target: "waiting",
                    };
                  }

                  const refused = serving.cancelled
                    ? "cancelled"
                    : "notAdmitted";

                  enq(actions.settle, {
                    ids: [serving.id],
                    outcome: isTold(event.output) ? "delivered" : refused,
                    self,
                  });

                  return {
                    context: { ...context, serving: undefined },
                    target: "#pump.live.idle",
                  };
                },
                src: "offer",
              },
            },
            // The answer is in: the key's next command waits until the actor is idle again (30 seconds at most).
            settling: {
              invoke: {
                input: () => ({ capped: true }),
                onDone: ({ context }) => ({
                  context: { ...context, serving: undefined },
                  target: "#pump.live.idle",
                }),
                src: "idle",
              },
            },
            // The actor was busy: it is offered the command again once it is idle; a caller that gave up ends the wait.
            waiting: {
              invoke: {
                input: () => ({ capped: false }),
                onDone: { target: "offering" },
                src: "idle",
              },
              on: {
                CANCEL: ({ actions, context, event, self }, enq) => {
                  if (servingOf(context).id === event.id) {
                    enq(actions.settle, {
                      ids: [event.id],
                      outcome: "cancelled",
                      self,
                    });

                    return {
                      context: { ...context, serving: undefined },
                      target: "#pump.live.idle",
                    };
                  }

                  if (!queues(context, event.id)) {
                    return;
                  }

                  enq(actions.settle, {
                    ids: [event.id],
                    outcome: "cancelled",
                    self,
                  });

                  return { context: withoutQueued(context, event.id) };
                },
              },
            },
          },
          tags: ["busy"],
        },
      },
    },
    stopped: { type: "final" },
    // Closes the actor's Scope, joining any commit it runs, then releases the claim: only now may another activation
    // hydrate the key. Whatever still waits moves to a fresh Pump.
    stopping: {
      entry: ({ actions, context, self }, enq) => {
        enq(actions.settle, {
          ids: queuedIds(context.queue),
          outcome: "requeue",
          self,
        });

        return { context: { ...context, queue: [] } };
      },
      invoke: {
        input: ({ context }) => ({ holder: context.holder }),
        onDone: { target: "stopped" },
        onError: { target: "stopped" },
        src: "stop",
      },
      on: {
        CANCEL: {},
        CLOSE: {},
        END: {},
        ENVELOPE: ({ actions, event, self }, enq) => {
          enq(actions.settle, { ids: [event.id], outcome: "requeue", self });
        },
        STEP_DOWN: {},
      },
      tags: ["busy"],
    },
    // The actor hears it is being stopped and finishes what it queued (10 seconds at most); whatever still waits moves
    // to a fresh Pump.
    yielding: {
      entry: ({ actions, context, self }, enq) => {
        enq(actions.settle, {
          ids: queuedIds(context.queue),
          outcome: "requeue",
          self,
        });

        return { context: { ...context, queue: [] } };
      },
      invoke: {
        input: ({ context }) => ({ flush: context.flush }),
        onDone: { target: "stopping" },
        onError: { target: "stopping" },
        src: "flush",
      },
      on: {
        CANCEL: {},
        CLOSE: {},
        END: {},
        ENVELOPE: ({ actions, event, self }, enq) => {
          enq(actions.settle, { ids: [event.id], outcome: "requeue", self });
        },
        STEP_DOWN: {},
      },
      tags: ["busy"],
    },
  },
});

type PumpActor = EffectActor<typeof pumpMachine>;

/** One queued entry's body: its event, whether its answer is in (and waiting for it), and its caller's outcome. */
const envelopeOf = <Event, E>(
  kind: typeof KindSchema.Type,
  event: () => Option.Option<Event>,
  replied: Effect.Effect<boolean>,
  reply: Effect.Effect<void>
) => ({
  done: Deferred.makeUnsafe<Settled, E | MailroomError>(),
  event,
  kind,
  replied,
  reply,
});

/** Whether an actor's snapshot says it still runs. */
const isActive = Schema.is(Schema.Struct({ status: Schema.Literal("active") }));

type PumpSnapshot = ReturnType<PumpActor["getSnapshot"]>;

type PumpEvent = Parameters<PumpActor["send"]>[0];

/** Whether a Pump still takes entries: it is claiming, hydrating, or live. */
const accepting = (snapshot: PumpSnapshot) =>
  isActive(snapshot) &&
  (snapshot.matches("claiming") ||
    snapshot.matches("hydrating") ||
    snapshot.matches("live"));

// ---------- the activation machine ----------

/** What the activation's effects reach: every Office's drain. */
const activationDesk = (drain: Effect.Effect<void>) => ({ drain });

class ActivationDesk extends Context.Service<
  ActivationDesk,
  ReturnType<typeof activationDesk>
>()("directorate/ActivationDesk") {}

/** Every Pump of the activation stops (its command in flight finishing first) and releases its claim. */
const drainLogic = createEffectLogic({
  effect: ActivationDesk.use((desk) => desk.drain),
});

/**
 * Whether this activation takes commands. `open` does. Standing down (the server lost its lease), every Pump stops,
 * then it is `suspended` until resumed; a resume asked while it still stands down applies once it has. Fenced (closing),
 * every Pump stops, and it ends `drained`.
 */
export const activationMachine = setupEffect({
  actors: { drain: drainLogic },
  schemas: {
    context: Schema.Struct({ resume: Schema.Boolean }),
    events: {
      FENCE: Schema.Struct({}),
      RESUME: Schema.Struct({}),
      SUSPEND: Schema.Struct({}),
    },
  },
}).createMachine({
  context: { resume: false },
  id: "activation",
  initial: "open",
  states: {
    drained: { type: "final" },
    fenced: {
      invoke: { onDone: { target: "drained" }, src: "drain" },
      on: { FENCE: {}, RESUME: {}, SUSPEND: {} },
      tags: ["busy"],
    },
    open: {
      on: {
        FENCE: { target: "fenced" },
        RESUME: {},
        SUSPEND: { target: "standingDown" },
      },
    },
    standingDown: {
      invoke: {
        onDone: ({ context }) => ({
          context: { ...context, resume: false },
          target: context.resume ? "open" : "suspended",
        }),
        src: "drain",
      },
      on: {
        FENCE: { target: "fenced" },
        RESUME: ({ context }) => ({ context: { ...context, resume: true } }),
        SUSPEND: ({ context }) => ({ context: { ...context, resume: false } }),
      },
      tags: ["busy"],
    },
    suspended: {
      on: {
        FENCE: { target: "fenced" },
        RESUME: { target: "open" },
        SUSPEND: {},
      },
    },
  },
});

type ActivationSnapshot = ReturnType<
  EffectActor<typeof activationMachine>["getSnapshot"]
>;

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
  /** The activation machine's own scope: it outlives the Layer's, since a drain may run past the close's cap. */
  const lifetime = yield* Scope.make();
  const deadLetterCount = yield* Ref.make(0);
  /** Each Office's drain, run as the activation fences or stands down. */
  const drains: Effect.Effect<void>[] = [];
  /** Synchronous probes, each true while its source is quiet: every Office's Pumps, and any `watch`ed source. */
  const quiet: (() => boolean)[] = [];
  /** Commands and events asked or told and not yet finished, queueing included. */
  let inflight = 0;
  /** What stops on close before the fence: the sources of new work, such as the event tap. */
  const closers: Effect.Effect<void>[] = [];
  /** The posted commands not yet heard (`post`): close waits for each to be answered, or to fail, before the root goes. */
  const posting = new Set<Fiber.Fiber<unknown, unknown>>();

  let count = 0;

  const activation = yield* createEffectActor(activationMachine).pipe(
    Effect.provideService(
      ActivationDesk,
      ActivationDesk.of(
        activationDesk(
          Effect.suspend(() =>
            Effect.all(drains, { concurrency: "unbounded", discard: true })
          )
        )
      )
    ),
    Effect.provideService(Scope.Scope, lifetime)
  );

  /** Sends `event` to the activation machine unless it has ended. */
  const tellActivation = (event: Parameters<typeof activation.send>[0]) =>
    Effect.suspend(() =>
      isActive(activation.getSnapshot())
        ? sendAndAwait(activation, event).pipe(Effect.ignore)
        : Effect.void
    );

  /**
   * Whether the activation takes no new command now: it stands down, is suspended, or is fenced. The process-wide fence
   * answers at once, as closing starts; the activation's state follows as it takes the FENCE.
   */
  const refusing = claims
    .isFenced(epoch)
    .pipe(
      Effect.map(
        (fenced) => fenced || !activation.getSnapshot().matches("open")
      )
    );

  const settledUnsafe = () =>
    inflight === 0 &&
    !activation.getSnapshot().hasTag("busy") &&
    quiet.every((probe) => probe());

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

  const nextId = () => RequestIdSchema.make(`${epoch}:${(count += 1)}`);

  /**
   * An Office for one actor family: one Pump per key, started on demand; it hydrates the key with `spec.hydrate` in a
   * Scope of its own, after its claim. The hydrate's services are those of the caller building the Office.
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
    /** The event the actor hears before it is stopped: a handover, an eviction, a drain, or a stand-down. */
    readonly yielding?: () => EventFromLogic<TLogic>;
  }) => {
    /** Waits until the actor can take a command; a stopped actor ends the wait. */
    const idle = (actor: EffectActor<TLogic>) =>
      waitFor(actor, (snapshot) => !spec.busy(snapshot)).pipe(
        Effect.catchTag("ActorStoppedError", () => Effect.void),
        Effect.asVoid
      );

    /** Fails `effect` with AskTimedOut once `deadline` passes, interrupting it (its entry is cancelled). */
    const bounded = <A, E>(
      effect: Effect.Effect<A, E>,
      key: K,
      requestId: RequestId,
      deadline: Duration.Input
    ) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: deadline,
          orElse: () =>
            Effect.fail(new AskTimedOut({ key: spec.claim(key), requestId })),
        })
      );

    return Effect.gen(function* opened() {
      const services = yield* Effect.context<Exclude<HR, Scope.Scope>>();
      const locks = yield* keyedLock;

      type Envelope = ReturnType<typeof envelopeOf<EventFromLogic<TLogic>, HE>>;

      /**
       * A key's Pump as the Office sees it: its machine, the actor it hydrated (once it has) and that actor's Scope, why
       * it failed (if it did), and `stopped`, done once the actor's Scope has closed and the claim is released. Its
       * queued entries' bodies live in `envelopes`.
       */
      const handleOf = (
        key: K,
        claim: ClaimKey,
        holder: string,
        resource: Scope.Closeable
      ) => ({
        aggregate: Option.none<EffectActor<TLogic>>(),
        claim,
        envelopes: new Map<RequestId, Envelope>(),
        failure: Option.none<Cause.Cause<HE | MailroomError>>(),
        holder,
        key,
        pump: Option.none<PumpActor>(),
        resource,
        stopped: Deferred.makeUnsafe<true>(),
      });

      type Handle = ReturnType<typeof handleOf>;

      const pumps = new Map<ClaimKey, Handle>();

      /** The handle's actor, if it hydrated one that still runs. */
      const liveActor = (handle: Handle) =>
        handle.aggregate.pipe(
          Option.filter((actor) => isActive(actor.getSnapshot()))
        );

      const snapshotOf = (handle: Handle) =>
        handle.pump.pipe(Option.map((pump) => pump.getSnapshot()));

      /** Whether the handle's Pump serves its actor now. */
      const isLive = (handle: Handle) =>
        Option.exists(
          snapshotOf(handle),
          (snapshot) => isActive(snapshot) && snapshot.matches("live")
        );

      /** Sends `event` to the handle's Pump unless it has stopped. */
      const send = (handle: Handle, event: PumpEvent) => {
        for (const pump of Option.toArray(handle.pump)) {
          if (isActive(pump.getSnapshot())) {
            pump.send(event);
          }
        }
      };

      /**
       * Asks `claim`'s holder to step down: a holder with no Pump of its own has no writer and gives the claim back if it
       * still has it; otherwise its Pump stops after what is queued ahead (a hydration in flight, the command in hand),
       * and only then releases.
       */
      const stepDown = (claim: ClaimKey, holder: string) =>
        Effect.suspend(() => {
          const handle = pumps.get(claim);

          if (!handle || handle.holder !== holder) {
            return claims.release(claim, holder).pipe(Effect.asVoid);
          }

          send(handle, { type: "STEP_DOWN" });

          return Deferred.await(handle.stopped).pipe(Effect.asVoid);
        });

      /** The desk of one Pump. */
      const deskOf = (handle: Handle) => {
        const { claim, holder } = handle;
        const thunk = () => run(stepDown(claim, holder));

        const failed = (failure: HE | MailroomError) =>
          Effect.sync(() => {
            handle.failure = Option.some(Cause.fail(failure));
          });

        const withActor = <A>(
          onNone: () => Effect.Effect<A>,
          onSome: (actor: EffectActor<TLogic>) => Effect.Effect<A>
        ) => Option.match(handle.aggregate, { onNone, onSome });

        const settleOne = (id: RequestId, outcome: Settled) =>
          Effect.suspend(() => {
            const envelope = handle.envelopes.get(id);
            handle.envelopes.delete(id);

            if (!envelope) {
              return Effect.void;
            }

            const { done } = envelope;

            return Match.value(outcome).pipe(
              Match.when("cancelled", () => Deferred.interrupt(done)),
              Match.when("failed", () =>
                Deferred.failCause(
                  done,
                  Option.getOrElse(handle.failure, () =>
                    Cause.fail(new MailroomClosed({ key: claim }))
                  )
                )
              ),
              Match.when("notAdmitted", () =>
                Deferred.fail(
                  done,
                  new NotAdmitted({ key: claim, requestId: id })
                )
              ),
              Match.when("writerStopped", () =>
                Deferred.fail(done, new WriterStopped({ key: claim }))
              ),
              Match.orElse((settled) => Deferred.succeed(done, settled))
            );
          });

        return PumpDesk.of({
          answer: (id) =>
            Effect.suspend(() => {
              const envelope = handle.envelopes.get(id);

              if (!envelope) {
                return Effect.succeed(true);
              }

              return withActor(
                () => envelope.replied,
                (actor) =>
                  Effect.raceFirst(
                    envelope.reply.pipe(Effect.as(true)),
                    waitFor(actor, () => false).pipe(
                      Effect.catchTag("ActorStoppedError", () => Effect.void),
                      Effect.andThen(envelope.replied)
                    )
                  )
              );
            }),
          attempt: (token) =>
            Effect.gen(function* attempt() {
              if (yield* refusing) {
                yield* failed(new MailroomClosed({ key: claim }));

                return "refused" as const;
              }

              const result = yield* claims.claim(claim, token, epoch, thunk);

              return yield* ClaimResultSchema.match(result, {
                Fenced: () =>
                  failed(new MailroomClosed({ key: claim })).pipe(
                    Effect.as("refused" as const)
                  ),
                Granted: () =>
                  Effect.sync(() => {
                    handle.failure = Option.none();

                    return "granted" as const;
                  }),
                HeldBy: (held) =>
                  failed(
                    new ClaimContested({ holder: held.holder, key: claim })
                  ).pipe(Effect.as("held" as const)),
              });
            }),
          cancel: (id) =>
            Effect.sync(() => {
              for (const actor of Option.toArray(liveActor(handle))) {
                actor.send(spec.cancel(id));
              }
            }),
          flush: (flush) =>
            withActor(
              () => Effect.void,
              (actor) => {
                const { yielding } = spec;

                if (!flush || !yielding || !isActive(actor.getSnapshot())) {
                  return Effect.void;
                }

                return sendAndAwait(actor, yielding()).pipe(
                  Effect.ignore,
                  Effect.andThen(snapshots(actor).pipe(Stream.runDrain)),
                  Effect.timeoutOption(FLUSH_DEADLINE),
                  Effect.asVoid
                );
              }
            ),
          fresh: (id) =>
            withActor(
              () => Effect.succeed("stopped" as const),
              (actor) =>
                Effect.gen(function* adopt() {
                  if (!handle.envelopes.has(id)) {
                    return "rejected" as const;
                  }

                  const changed = spec.stale
                    ? yield* spec.stale(handle.key, actor.getSnapshot())
                    : Option.none();

                  if (Option.isNone(changed)) {
                    return "ok" as const;
                  }

                  const adopted = yield* sendAndAwait(
                    actor,
                    changed.value
                  ).pipe(
                    Effect.as("ok" as const),
                    Effect.catchTags({
                      ActorStoppedError: () =>
                        Effect.succeed("stopped" as const),
                      EventRejectedError: () =>
                        Effect.succeed("rejected" as const),
                    })
                  );

                  if (isFresh(adopted)) {
                    yield* idle(actor);
                  }

                  return adopted;
                })
            ),
          hydrate: (token) =>
            Effect.gen(function* hydrate() {
              const actor = yield* spec
                .hydrate(handle.key)
                .pipe(
                  Effect.provideService(Scope.Scope, handle.resource),
                  Effect.provideContext(services)
                );

              const kept = yield* claims.holderOf(claim);

              if (yield* refusing) {
                yield* failed(new MailroomClosed({ key: claim }));

                return false;
              }

              if (kept?.holder !== token) {
                yield* failed(
                  new ClaimContested({ holder: kept?.holder ?? "", key: claim })
                );

                return false;
              }

              handle.aggregate = Option.some(actor);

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
                Effect.forkIn(handle.resource)
              );

              // An actor that reaches a final state, or stops, ends its Pump.
              yield* snapshots(actor).pipe(
                Stream.runDrain,
                Effect.andThen(
                  Effect.sync(() => {
                    send(handle, { type: "END" });
                  })
                ),
                Effect.forkIn(handle.resource)
              );

              return true;
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => {
                  handle.failure = Option.some(cause);

                  return false;
                })
              )
            ),
          idle: (capped) =>
            withActor(
              () => Effect.void,
              (actor) =>
                capped
                  ? idle(actor).pipe(
                      Effect.timeoutOption(CLOSE_DEADLINE),
                      Effect.asVoid
                    )
                  : idle(actor)
            ),
          offer: (id) =>
            Effect.suspend(() => {
              const envelope = handle.envelopes.get(id);

              if (!envelope) {
                return Effect.succeed("ignored" as const);
              }

              return withActor(
                () => Effect.succeed("stopped" as const),
                (actor) =>
                  Option.match(envelope.event(), {
                    onNone: () => Effect.succeed("told" as const),
                    onSome: (event) => {
                      // A told event is delivered once; a stop after delivery leaves it delivered.
                      if (isTell(envelope.kind)) {
                        return sendAndAwait(actor, event).pipe(
                          Effect.as("told" as const),
                          Effect.catchTags({
                            ActorStoppedError: () =>
                              Effect.succeed("told" as const),
                            EventRejectedError: () =>
                              Effect.succeed("told" as const),
                          })
                        );
                      }

                      // Stopping fails every receipt, even one for an event the actor took first: its snapshot tells.
                      return sendAndAwait(actor, event).pipe(
                        Effect.map((snapshot) => {
                          if (spec.accepted(snapshot) === id) {
                            return "admitted" as const;
                          }

                          return spec.busy(snapshot)
                            ? ("busy" as const)
                            : ("ignored" as const);
                        }),
                        Effect.catchTags({
                          ActorStoppedError: () =>
                            Effect.succeed(
                              spec.accepted(actor.getSnapshot()) === id
                                ? ("admitted" as const)
                                : ("stopped" as const)
                            ),
                          EventRejectedError: () =>
                            Effect.succeed("rejected" as const),
                        })
                      );
                    },
                  })
              );
            }),
          settle: (ids, outcome) =>
            Effect.forEach(ids, (id) => settleOne(id, outcome), {
              discard: true,
            }),
          // Released, the stop is announced on the key's bulletin: an observer in any activation hears it at once, and
          // follows the aggregate to wherever its writer is next.
          stop: (token) =>
            Scope.close(handle.resource, Exit.void).pipe(
              Effect.andThen(claims.release(claim, token)),
              Effect.andThen(claims.announce(claim)),
              Effect.andThen(
                Effect.sync(() => {
                  if (pumps.get(claim) === handle) {
                    pumps.delete(claim);
                  }
                })
              ),
              Effect.ensuring(Deferred.succeed(handle.stopped, true)),
              Effect.uninterruptible
            ),
          wait: () =>
            claims
              .yield(claim)
              .pipe(Effect.timeoutOption(CLOSE_DEADLINE), Effect.asVoid),
        });
      };

      /** Starts a Pump for `key` in a fresh Scope; it claims and hydrates on its own. */
      const start = (key: K, claim: ClaimKey) =>
        Effect.gen(function* started() {
          const scope = yield* Scope.fork(root, "sequential");
          const resource = yield* Scope.fork(scope, "sequential");
          const handle = handleOf(key, claim, nextId(), resource);
          pumps.set(claim, handle);

          const pump = yield* createEffectActor(pumpMachine, {
            input: { claim, holder: handle.holder },
          }).pipe(
            Effect.provideService(PumpDesk, deskOf(handle)),
            Effect.provideService(Scope.Scope, scope)
          );

          handle.pump = Option.some(pump);

          // A stopped Pump's own Scope closes: nothing of it outlives its claim.
          yield* Deferred.await(handle.stopped).pipe(
            Effect.andThen(Scope.close(scope, Exit.void)),
            Effect.forkIn(root)
          );

          return handle;
        }).pipe(Effect.uninterruptible);

      // Quiet while every Pump of this family has stopped, or idles with nothing queued in front of an idle actor.
      quiet.push(() =>
        [...pumps.values()].every((handle) =>
          Option.match(snapshotOf(handle), {
            onNone: () => false,
            onSome: (snapshot) =>
              !isActive(snapshot) ||
              (snapshot.matches("live.idle") &&
                snapshot.context.queue.length === 0 &&
                Option.match(liveActor(handle), {
                  onNone: () => true,
                  onSome: (actor) => !spec.busy(actor.getSnapshot()),
                })),
          })
        )
      );

      // Draining stops every Pump: its command in flight ends, its actor hears it is being stopped, then its Scope
      // closes and its claim goes. A Pump started meanwhile is caught by the next pass.
      const drain: Effect.Effect<void> = Effect.suspend(() => {
        const running = [...pumps.values()].filter(
          (handle) => !Deferred.isDoneUnsafe(handle.stopped)
        );

        if (!running.length) {
          return Effect.void;
        }

        return Effect.forEach(
          running,
          (handle) => {
            send(handle, { flush: true, type: "CLOSE" });

            return Deferred.await(handle.stopped);
          },
          { concurrency: "unbounded", discard: true }
        ).pipe(Effect.andThen(drain));
      });

      drains.push(drain);

      /** The key's Pump, starting one if none takes entries; one that is stopping is waited for first. */
      const pumpFor = (key: K) => {
        const claim = spec.claim(key);

        return locks.withPermit(
          claim,
          Effect.gen(function* pumped() {
            if (yield* refusing) {
              return yield* new MailroomClosed({ key: claim });
            }

            const found = pumps.get(claim);

            if (found && Option.exists(snapshotOf(found), accepting)) {
              return found;
            }

            if (found) {
              yield* Deferred.await(found.stopped);
            }

            if (yield* refusing) {
              return yield* new MailroomClosed({ key: claim });
            }

            return yield* start(key, claim);
          })
        );
      };

      /**
       * Queues one entry on the key's Pump and waits for how it ends for its caller, with the Pump it ended on. A Pump
       * that stopped before it ran the entry hands it to a fresh one; an actor that stopped before admitting it is
       * hydrated again, once. Interrupting the caller takes the entry out of the queue, or marks the one in hand (an
       * admitted command hears its family's cancel).
       */
      const submit = (
        key: K,
        kind: typeof KindSchema.Type,
        event: () => Option.Option<EventFromLogic<TLogic>>,
        requestId: RequestId,
        replied: Effect.Effect<boolean>,
        reply: Effect.Effect<void>
      ) => {
        const attempt: Effect.Effect<
          readonly [Settled, Handle],
          HE | MailroomError | Resubmit
        > = pumpFor(key).pipe(
          Effect.flatMap((handle) =>
            Effect.suspend(() => {
              const envelope = envelopeOf<EventFromLogic<TLogic>, HE>(
                kind,
                event,
                replied,
                reply
              );

              handle.envelopes.set(requestId, envelope);
              send(handle, { id: requestId, kind, type: "ENVELOPE" });

              return Deferred.await(envelope.done).pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    send(handle, { id: requestId, type: "CANCEL" });
                  })
                ),
                Effect.flatMap((outcome) =>
                  isResubmitted(outcome)
                    ? Effect.fail(
                        new Resubmit({ key: handle.claim, reason: outcome })
                      )
                    : Effect.succeed([outcome, handle] as const)
                )
              );
            })
          )
        );

        return counted(
          Effect.suspend(() => {
            // Two budgets, spent independently: a requeue does not use up the rehydrate, nor the reverse.
            const left = { rehydrate: 1, requeue: REQUEUES };

            return attempt.pipe(
              Effect.retry({
                while: (error) => {
                  if (!isResubmit(error) || left[error.reason] === 0) {
                    return false;
                  }

                  left[error.reason] -= 1;

                  return true;
                },
              }),
              Effect.catchIf(isResubmit, ({ key: claim }) =>
                Effect.fail(new WriterStopped({ key: claim }))
              )
            );
          })
        );
      };

      /** The key's live actor, claiming and hydrating it if none runs here: an observer's place in the key's queue. */
      const liveFor = (key: K, requestId: RequestId) =>
        submit(
          key,
          "watch",
          () => Option.none(),
          requestId,
          Effect.succeed(true),
          Effect.void
        ).pipe(
          Effect.flatMap(([, handle]) =>
            Effect.fromOption(liveActor(handle)).pipe(
              Effect.mapError(() => new WriterStopped({ key: handle.claim }))
            )
          )
        );

      /** The key's actor while its Pump serves it here. */
      const served = (key: K) =>
        Option.fromNullishOr(pumps.get(spec.claim(key))).pipe(
          Option.filter(isLive),
          Option.flatMap(liveActor)
        );

      return {
        /**
         * The key's actor, if one runs in this activation now (served, or still stopping); none otherwise. Never
         * hydrates and never claims: a stopped actor is never handed out, so after a handover it is none here.
         */
        actor: (key: K) =>
          Effect.sync(() =>
            Option.fromNullishOr(pumps.get(spec.claim(key))).pipe(
              Option.flatMap(liveActor)
            )
          ),
        /**
         * Sends the command `event(requestId)` to the key's actor and waits for its answer on `channel`, FIFO with the
         * key's other commands, within the channel's deadline (queueing included). Interrupting the caller sends the
         * family's cancel; a commit in flight still finishes before the key's next command. The caller has its answer as
         * soon as it is given: waiting for the actor to be idle again is the Pump's, not the caller's.
         */
        ask: <A, E>(
          channel: Channel<A, E>,
          key: K,
          event: (requestId: RequestId) => EventFromLogic<TLogic>
        ) => {
          const requestId = nextId();

          return Effect.gen(function* asked() {
            const started = yield* Clock.currentTimeMillis;
            const reply = yield* channel.open(requestId);

            const [, handle] = yield* bounded(
              submit(
                key,
                "ask",
                () => Option.some(event(requestId)),
                requestId,
                Deferred.isDone(reply),
                Deferred.await(reply).pipe(Effect.asVoid)
              ),
              key,
              requestId,
              channel.deadline
            );

            const answer = yield* Deferred.await(reply);
            const now = yield* Clock.currentTimeMillis;

            // What the command set going after its answer (a filing's epilogue) settles before the caller reads on,
            // within what is left of its deadline; the Pump's own wait, not this one, holds the key's next command.
            yield* Option.match(liveActor(handle), {
              onNone: () => Effect.void,
              onSome: (actor) =>
                idle(actor).pipe(
                  Effect.timeoutOption(
                    Math.max(
                      0,
                      Duration.toMillis(channel.deadline) - (now - started)
                    )
                  )
                ),
            });

            return yield* answer;
          }).pipe(Effect.ensuring(channel.forget(requestId)));
        },
        /**
         * Sends `event` straight to the key's actor while its Pump serves it here, never behind the key's FIFO: true if
         * the actor took it. It never hydrates, claims, or queues: false when no actor is served here (none runs, it is
         * coming up, yielding, or stopping) or the actor stopped or refused the event first.
         */
        direct: (key: K, event: EventFromLogic<TLogic>) =>
          Effect.suspend(() =>
            Option.match(served(key), {
              onNone: () => Effect.succeed(false),
              onSome: (actor) =>
                sendAndAwait(actor, event).pipe(
                  Effect.as(true),
                  Effect.catchTags({
                    ActorStoppedError: () => Effect.succeed(false),
                    EventRejectedError: () => Effect.succeed(false),
                  })
                ),
            })
          ),
        /** Stops the key's actor here, if it runs, after what is queued for it, and releases its claim. */
        evict: (key: K) =>
          Effect.suspend(() => {
            const handle = pumps.get(spec.claim(key));

            if (!handle) {
              return Effect.void;
            }

            send(handle, { flush: false, type: "CLOSE" });

            return Deferred.await(handle.stopped).pipe(Effect.asVoid);
          }),
        /** The keys whose actors run in this activation now. */
        keys: Effect.sync(() =>
          [...pumps.values()].flatMap((handle) =>
            isLive(handle) ? [handle.key] : []
          )
        ),
        /**
         * A live Stream of the key's actor's snapshots, hydrating it if it does not run; it ends when the actor stops.
         * Claiming and hydrating wait at most a tool's deadline.
         */
        observe: (key: K) => {
          const requestId = nextId();

          return Stream.unwrap(
            bounded(
              liveFor(key, requestId),
              key,
              requestId,
              TOOL_DEADLINE
            ).pipe(Effect.map((actor) => snapshots(actor)))
          );
        },
        /** The committed snapshot of the key's actor, if it runs in this activation; none otherwise. Never hydrates. */
        peek: (key: K) =>
          Effect.sync(() =>
            Option.fromNullishOr(pumps.get(spec.claim(key))).pipe(
              Option.filter(isLive),
              Option.flatMap(liveActor),
              Option.map((actor) => actor.getSnapshot())
            )
          ),
        /**
         * Queues the command `event(requestId)` on the key's Pump, FIFO with its other commands, and hands it to the
         * activation: from now on the command is the Pump's and the activation's, never its caller's, so a caller that
         * stops waiting (a hook at its deadline) neither withdraws nor orphans it. It is served in its turn within the
         * channel's deadline (queueing included), moved to a fresh Pump if the one it queued on stops first, and `then`
         * hears how it ended, on the same fiber: its answer, or why it never got one (the activation closed or stood down
         * before it ran, its writer stopped, or it ran out of time), so its owner can mark what it carried owed. That
         * fiber runs in the activation's root scope, which closes only after every Pump has stopped and every posted
         * command was heard (that wait is capped at CLOSE_DEADLINE: one still unheard then is interrupted as the root
         * closes, and `then` hears the interruption): nothing of it outlives the activation, and none goes unheard.
         * `settled`: the command's outcome, for a caller that waits on it.
         */
        post: <A, E>(
          channel: Channel<A, E>,
          key: K,
          event: (requestId: RequestId) => EventFromLogic<TLogic>,
          then: (
            exit: Exit.Exit<A, E | HE | MailroomError>
          ) => Effect.Effect<void>
        ) =>
          Effect.gen(function* posted() {
            const requestId = nextId();
            const reply = yield* channel.open(requestId);

            /** Whether `then` has heard the command's outcome: once only, even if the root closes while it runs. */
            let heard = false;

            const hear = (exit: Exit.Exit<A, E | HE | MailroomError>) =>
              Effect.suspend(() => {
                heard = true;

                return then(exit);
              });

            const delivered = submit(
              key,
              "ask",
              () => Option.some(event(requestId)),
              requestId,
              Deferred.isDone(reply),
              Deferred.await(reply).pipe(Effect.asVoid)
            ).pipe(
              (effect) => bounded(effect, key, requestId, channel.deadline),
              Effect.andThen(Deferred.await(reply)),
              Effect.flatten,
              Effect.exit,
              Effect.tap(hear),
              // Interrupted before it was heard (the activation's root closed first): `then` hears that it was never
              // answered, so its owner marks what it carried owed.
              Effect.onInterrupt((interruptors) =>
                heard
                  ? Effect.void
                  : hear(Exit.failCause(Cause.interrupt(...interruptors)))
              ),
              Effect.ensuring(channel.forget(requestId)),
              Effect.flatten
            );

            // A closing activation's root scope may be gone: refused now, the owner hears it at once.
            if (yield* refusing) {
              const closed = new MailroomClosed({ key: spec.claim(key) });

              yield* channel.forget(requestId);
              yield* then(Exit.fail(closed));

              return { settled: Effect.fail(closed) };
            }

            const fiber = yield* Effect.forkIn(delivered, root);

            posting.add(fiber);
            fiber.addObserver(() => posting.delete(fiber));

            return { settled: Fiber.join(fiber) };
          }),
        /**
         * Sends `event` to the key's actor, FIFO with its commands, without waiting for any answer; claiming,
         * hydrating, and queueing wait at most a tool's deadline.
         */
        tell: (key: K, event: EventFromLogic<TLogic>) => {
          const requestId = nextId();

          return bounded(
            submit(
              key,
              "tell",
              () => Option.some(event),
              requestId,
              Effect.succeed(true),
              Effect.void
            ).pipe(Effect.asVoid),
            key,
            requestId,
            TOOL_DEADLINE
          );
        },
      };
    });
  };

  /** No new commands and no new claims from now on: every Pump stops, each after its command in flight. */
  const fence = claims
    .fence(epoch)
    .pipe(Effect.andThen(tellActivation({ type: "FENCE" })));

  /** Resolves once the activation's snapshot passes, or the activation has stopped. */
  const until = (pass: (snapshot: ActivationSnapshot) => boolean) =>
    waitFor(activation, pass).pipe(
      Effect.catchTag("ActorStoppedError", () => Effect.void),
      Effect.asVoid
    );

  /** Resolves once every Pump of a fenced activation has stopped. */
  const drained = until((snapshot) => snapshot.matches("drained"));

  // Closing: the sources of new work stop, no new commands from now on, and each Pump's command in flight finishes, then
  // its actor stops and releases its claim. The closer waits at most 30 seconds; a writer still committing then finishes
  // in the background, keeping its claim, so no other activation can hydrate a second writer before it stops. Only once
  // every writer has stopped does `afterDrain` close, and with it the server lease.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* close() {
      yield* Effect.all(closers, { concurrency: "unbounded", discard: true });
      yield* fence;

      const finishing = yield* drained.pipe(
        // Every posted command is heard before the root goes: answered, failed, or owed by its owner. One whose owner
        // still runs past the close's cap is interrupted as the root closes, and hears that instead.
        Effect.andThen(
          Effect.suspend(() => Fiber.awaitAll([...posting])).pipe(
            Effect.timeoutOption(CLOSE_DEADLINE)
          )
        ),
        Effect.andThen(Scope.close(root, Exit.void)),
        // Nothing of this epoch runs now: whatever it still holds, it holds by mistake.
        Effect.andThen(claims.releaseAll(epoch)),
        Effect.andThen(
          Effect.sync(() => {
            inspection().settled.delete(epoch);
          })
        ),
        Effect.ensuring(Scope.close(afterDrain, Exit.void)),
        Effect.ensuring(Scope.close(lifetime, Exit.void)),
        Effect.uninterruptible,
        Effect.forkDetach
      );

      const finished = yield* Fiber.join(finishing).pipe(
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
    /**
     * Runs `effect` on a fiber of the activation's own, which no caller waits for: it lives in the activation's root
     * scope, beside its Pumps, and is interrupted only once every Pump has stopped, as the activation closes. What it
     * does must be bounded or interruptible; nothing of it outlives the activation.
     */
    detach: <A, E>(effect: Effect.Effect<A, E>) => Effect.forkIn(effect, root),
    /** Resolves once the activation, fenced, has stopped every Pump. */
    drained,
    epoch,
    /** Fences the activation now, ahead of closing: no new command or claim, and every Pump stops after its command. */
    fence,
    office,
    /**
     * Resolves once the activation takes commands: at once while it is open, and once a stand-down still draining has
     * finished and a resume opened it. True if it is open then; false if it was fenced or stopped instead.
     */
    opened: until(
      (snapshot) =>
        snapshot.matches("open") ||
        snapshot.matches("fenced") ||
        snapshot.matches("drained")
    ).pipe(
      Effect.andThen(
        Effect.sync(
          () =>
            isActive(activation.getSnapshot()) &&
            activation.getSnapshot().matches("open")
        )
      )
    ),
    /** Resumes an activation that stood down (once it has): actors start on demand again. */
    resume: tellActivation({ type: "RESUME" }),
    /** Whether the activation is quiet now: nothing asked or told in flight, and no Pump or actor busy. */
    settled: Effect.sync(settledUnsafe),
    /**
     * Stands the activation down at once (the server lost its lease): no actor starts from now on, and every running
     * one stops (a commit in flight finishes first, then it hears it is being stopped) and releases its claim; resolves
     * once all have. `resume` lifts it.
     */
    suspend: tellActivation({ type: "SUSPEND" }).pipe(
      Effect.andThen(
        until(
          (snapshot) =>
            !snapshot.matches("standingDown") && !snapshot.matches("fenced")
        )
      )
    ),
    /** Whether the activation takes commands now: open, neither standing down, suspended, nor fenced. */
    taking: refusing.pipe(Effect.map((refused) => !refused)),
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
