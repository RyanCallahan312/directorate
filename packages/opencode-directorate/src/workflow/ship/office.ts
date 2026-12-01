import type {
  CommandDefinition,
  CommandInvocation,
} from "@opencode/plugin/effect/command";
import type {
  SessionContext,
  SessionIdle,
} from "@opencode/plugin/effect/session";
import { createEffectActor } from "@xstate/effect";
// The Ship Office: this activation's front for its Ship actors, one per ship session, claimed process-wide as
// `ship:<sessionID>`. Commands and new seals ask the session's actor through the Mailroom, FIFO, within a tool's
// deadline. Host events, the idle hook, and a model request's render go straight to the live actor instead (the
// Office's `direct`), never behind a job in flight, and wait at most a hook's deadline: the actor admits each in any
// state (a render in its `context` region, an event into its inbox), so a sender that stops waiting once the actor took
// the event loses nothing, and the ordered event consumer still hears the ship finish an event before the review takes
// its share whenever the ship is quick enough. An event no actor took within the deadline fails the tap's share, and
// the Station marks that ship to reconcile from the host's record. `status` reads plugin storage, or the live actor's
// committed ship when storage does not answer in time, and never waits behind a job.
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Function,
  Match,
  Option,
  Schema,
  Stream,
} from "effect";

import { Liaison } from "../../feature/agents/agent.ts";
import type { SessionEvent } from "../../feature/dispatch/dispatch.ts";
import { warnUnlessInterrupted } from "../../platform/error.ts";
import { MessageIdSchema, SessionIdSchema } from "../../platform/host-id.ts";
import type { SessionId } from "../../platform/host-id.ts";
import type { Channel, RequestId } from "../../platform/platform.ts";
import {
  bindHostAdapter,
  asHook,
  beforeHookDeadline,
  WriterCarryover,
  HOOK_DEADLINE,
  Host,
  IO_CONCURRENCY,
  isShutdown,
  isUserStop,
  hostLocationKey,
  KeyedActorFamily,
  Mailroom,
  MailroomClosed,
  pastHookDeadline,
  RequestIdSchema,
  shipClaim,
} from "../../platform/platform.ts";
import { currentEpochMillis } from "../../platform/stored.ts";
import type { Seal } from "../../seal/record.ts";
import type { ReviewScope } from "../review/request.ts";
import type { ShipId } from "../review/ship-link.ts";
import {
  describe,
  hasAttachments,
  isStatus,
  parseShipCommand,
  refusesAttachments,
  ShipCommandRefused,
  ShipStatus,
} from "./command.ts";
import { ShipDesk } from "./desk.ts";
import { ShipIdentity } from "./effect/identity.ts";
import { inboxKind, isSubagentWork, isUserTurn } from "./evidence.ts";
import { shipCapabilities } from "./logic.ts";
import type { RenderReply } from "./logic.ts";
import { shipMachine } from "./machine/machine.ts";
import {
  awaitShipStopped,
  committedShip,
  handoverOfWriter,
  writerReaders,
} from "./machine/selectors.ts";
import { HandoverSchema } from "./protocol.ts";
import type { ShipState } from "./state.ts";
import { isRunning } from "./state.ts";
import { ShipStore, ShipWriter, STORAGE_DEADLINE } from "./storage.ts";

const asMessageId = Schema.decodeUnknownOption(MessageIdSchema);

/** A ship's handover as text on the process-wide table, which any module copy decodes alike. */
const HandoverText = Schema.fromJsonString(HandoverSchema);

const decodeHandover = Schema.decodeUnknownOption(HandoverText);

const encodeHandover = Schema.encodeSync(HandoverText);

/** No handover: nothing queued, no input's kind known. */
const nothingHanded = HandoverSchema.make({ inbox: [], kinds: {} });

/** No Ship actor took a host event within a hook's deadline: the ship reconciles from the host's record instead. */
export class ShipEventUnheard extends Schema.TaggedError<
  ShipEventUnheard,
  { readonly brand: unique symbol }
>()("ShipEventUnheard", { session: SessionIdSchema }) {
  override get message() {
    return `The ship in ${this.session} did not take a host event within ${Duration.format(HOOK_DEADLINE)}; it reconciles from the host's record.`;
  }
}

/** What `status` shows for `ship`, as a refusal its caller reads. */
const statusOf = (ship: ShipState | undefined) =>
  new ShipStatus({
    message: ship ? describe(ship) : "No Directorate ship in this session.",
  });

export const registerShip = Effect.fn("Ship.register")(
  function* registerShip() {
    const host = yield* Host;
    const mailroom = yield* Mailroom;
    const carryover = yield* WriterCarryover;
    const desk = yield* ShipDesk;
    const { replies } = desk;
    const storage = yield* ShipStore;
    const writer = yield* ShipWriter;
    const { run } = yield* ShipIdentity;
    const { location } = storage;

    let sent = 0;

    // A render, a host event, or the idle hook reaches the session's actor with the Office's `direct`, never behind the
    // job its FIFO serves; after a handover the Office never hands out the stopped actor, so the next send hydrates a
    // fresh one here, claiming the ship back.
    const family = yield* KeyedActorFamily;

    const office = yield* family.register({
      ...writerReaders,
      cancel: (requestId) => ({ requestId, type: "cancel" as const }),
      claim: shipClaim,
      hydrate: (sessionID: SessionId) =>
        Effect.gen(function* hydrate() {
          const key = shipClaim(sessionID);
          const { owned, ship } = yield* storage.load(sessionID);
          const intent = yield* storage.intent(sessionID);

          // What the ship's last writer in the process left: the events its inbox never took up, taken up here first,
          // and a reconciliation owed for a job it was cut off in. Text another module copy can read the same way.
          const text = yield* carryover.takeLeft(key);

          const left = Option.flatMap(
            Option.fromNullishOr(text),
            decodeHandover
          );

          // A handover this copy cannot read (another release's) is reconciled from the host's record instead.
          const owed =
            (yield* carryover.takeReconcile(key)) ||
            (text !== undefined && Option.isNone(left));

          // Every plugin-storage step the actor started is joined once it has stopped (registered before it, so it
          // runs after), and only then does the Pump release the claim, and the activation its lease.
          yield* Effect.addFinalizer(() => writer.landed(sessionID));

          const actor = yield* createEffectActor(shipMachine, {
            input: {
              attaching: Option.isSome(intent),
              handed: Option.getOrElse(left, () => nothingHanded),
              owed,
              owned,
              run,
              sessionID,
              ship,
            },
          });

          // As the actor stops (registered after it, so it runs first, while it still runs): what its inbox still
          // holds is handed to the ship's next writer, with the job in hand if it was still reading (it wrote nothing);
          // a job cut off past that leaves a reconciliation owed.
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* leaving() {
              const { owesReconcile, payload } = handoverOfWriter(actor);

              if (payload.inbox.length || Object.keys(payload.kinds).length) {
                yield* carryover.leave(key, encodeHandover(payload));
              }

              if (owesReconcile) {
                yield* carryover.oweReconcile(key);
              }
            })
          );

          return actor;
        }),
      yielding: () => ({ type: "YIELD" as const }),
    });

    /** Whether an actor runs the session's ship in this activation now. */
    const runsHere = (sessionID: SessionId) =>
      office.actor(sessionID).pipe(Effect.map(Option.isSome));

    /** Whether this activation should hand the session's events to a Ship actor: one runs here, or the ship is this location's. */
    const wanted = (sessionID: SessionId) =>
      Effect.gen(function* isWanted() {
        return (
          (yield* runsHere(sessionID)) || (yield* storage.load(sessionID)).owned
        );
      });

    /** The session's ship as plugin storage holds it, read on a hook path: within the hook's deadline. */
    const storedOnHook = (sessionID: SessionId) =>
      storage
        .load(sessionID)
        .pipe(beforeHookDeadline(`the ship of ${sessionID}`));

    type ShipEvent = Parameters<typeof office.tell>[1];

    /**
     * Admits `event(requestId)` into the session's actor with the Office's `direct` (bringing the actor up here first
     * if none is served), then waits on `channel` for its answer, for the actor to stop, or for what is left of the hook's
     * deadline (HOOK_DEADLINE from the start for the tap), whichever comes first. None when no actor took the event within
     * the deadline; otherwise its answer, or `none` when none came in time: the actor admits the event in any state, so
     * once taken it is taken up in turn.
     */
    const deliver = <A>(
      channel: Channel<A, never>,
      sessionID: SessionId,
      event: (requestId: RequestId) => ShipEvent,
      none: A
    ) => {
      sent += 1;

      const requestId = RequestIdSchema.make(
        `${mailroom.epoch}:direct:${sent}`
      );

      return asHook(
        Effect.gen(function* delivering() {
          const reply = yield* channel.open(requestId);
          const message = event(requestId);

          const brought = office.observe(sessionID).pipe(
            Stream.take(1),
            Stream.runDrain,
            Effect.andThen(office.direct(sessionID, message)),
            Effect.orElseSucceed(() => false)
          );

          const taken = yield* office.direct(sessionID, message).pipe(
            Effect.flatMap((took) => (took ? Effect.succeed(true) : brought)),
            beforeHookDeadline(`the ship in ${sessionID}`),
            Effect.catchTag("HookDeadlinePassed", () => Effect.succeed(false))
          );

          if (!taken) {
            return Option.none<A>();
          }

          const stopped = Option.match(yield* office.actor(sessionID), {
            onNone: () => Effect.succeed(none),
            onSome: (actor) => awaitShipStopped(actor).pipe(Effect.as(none)),
          });

          return Option.some(
            yield* Effect.raceFirst(
              Deferred.await(reply).pipe(
                Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : none))
              ),
              stopped
            ).pipe(
              beforeHookDeadline(`the ship in ${sessionID}`),
              Effect.catchTag("HookDeadlinePassed", () => Effect.succeed(none))
            )
          );
        })
      ).pipe(Effect.ensuring(channel.forget(requestId)));
    };

    /**
     * Hands the session's actor a host event, if the ship is this activation's to drive: the tap's share is done once the
     * actor admitted the event into its inbox. One no actor took within a hook's deadline (none could be brought up, the
     * claim stayed elsewhere, the activation closes, the actor stopped first) fails ShipEventUnheard, so the Station
     * marks the ship to reconcile from the host's record.
     */
    const tell = (
      sessionID: SessionId,
      event: (requestId: RequestId) => ShipEvent
    ) =>
      Effect.gen(function* told() {
        if (!(yield* wanted(sessionID))) {
          return;
        }

        const taken = yield* deliver(replies.hooks, sessionID, event, true);

        if (Option.isNone(taken)) {
          return yield* new ShipEventUnheard({ session: sessionID });
        }
      });

    /**
     * Marks the session's ship to reconcile from the host's record, if it is this activation's to drive. It never waits
     * for a ship to come up: its live actor hears `RECONCILE` at once, in any state; one not served here is marked owed
     * (its next writer in the process reconciles as it comes up) and brought up on the activation's own fiber (taking
     * the ship back if it must).
     */
    const reconcile = (sessionID: SessionId) =>
      Effect.gen(function* marked() {
        if (!(yield* wanted(sessionID))) {
          return;
        }

        if (
          !(yield* office.direct(sessionID, { type: "RECONCILE" as const }))
        ) {
          yield* carryover.oweReconcile(shipClaim(sessionID));
          yield* mailroom.detach(
            office.tell(sessionID, { type: "RECONCILE" as const }).pipe(
              Effect.catchTag("MailroomClosed", () => Effect.void),
              warnUnlessInterrupted(`could not reconcile ship in ${sessionID}`)
            )
          );
        }
      }).pipe(
        warnUnlessInterrupted(`could not reconcile ship in ${sessionID}`)
      );

    // ---------- the command ----------
    const execute = ({ sessionID, prompt, delivery }: CommandInvocation) =>
      Effect.gen(function* runCommand() {
        const raw = prompt.text;
        const command = parseShipCommand(raw);

        if (refusesAttachments(command) && hasAttachments(prompt)) {
          return yield* new ShipCommandRefused({
            message: `The ${raw.trim().toLowerCase()} command does not accept attachments. Run it without attachments.`,
          });
        }

        // Status writes nothing and never waits behind a job: it reads the stored record, which every job's answer
        // follows (an actor adopts its write only after answering), or the live actor's committed ship when storage
        // does not answer in time.
        if (isStatus(command)) {
          const stored = yield* storage
            .load(sessionID)
            .pipe(
              Effect.timeoutOption(STORAGE_DEADLINE),
              Effect.option,
              Effect.map(Option.flatten)
            );

          const held = Option.isSome(stored)
            ? Option.none()
            : yield* office.peekWith(sessionID, committedShip);

          return yield* statusOf(
            Option.isSome(stored)
              ? stored.value.ship
              : Option.getOrUndefined(held)
          );
        }

        const asked: Parameters<typeof desk.invocations.forget>[0][] = [];

        return yield* office
          .ask(replies.commands, sessionID, (requestId) => {
            asked.push(requestId);
            desk.invocations.retain(requestId, { delivery, prompt, sessionID });

            return {
              attachments: hasAttachments(prompt),
              command,
              requestId,
              type: "COMMAND" as const,
            };
          })
          .pipe(
            Effect.ensuring(
              Effect.sync(() => {
                for (const requestId of asked) {
                  desk.invocations.forget(requestId);
                }
              })
            )
          );
      });

    // ---------- a new seal ----------
    /** Bind at creation. The kickoff's ship id distinguishes its review from other children of the same parent. */
    const sealed = Effect.fn("Ship.sealed")(function* sealed(
      seal: Seal,
      shipID?: ShipId,
      scope?: ReviewScope
    ) {
      if (
        !Liaison.is(seal.owner) ||
        !seal.ownerSession ||
        (!shipID && !seal.recheckOf)
      ) {
        return;
      }

      const { parentID } = yield* host.session.get({
        sessionID: seal.ownerSession,
      });

      if (!parentID || !(yield* wanted(parentID))) {
        return;
      }

      yield* office.ask(replies.events, parentID, (requestId) => ({
        recheckOf: seal.recheckOf,
        requestId,
        scope,
        seal: seal.id,
        ship: shipID,
        type: "SEALED" as const,
      }));
    }, warnUnlessInterrupted("could not associate seal with ship"));

    // ---------- hooks ----------
    // Only idle observes background work. Ordered parent inbox deliveries consume its completion notices.
    const idle = ({ sessionID, background }: SessionIdle) =>
      Effect.gen(function* observeBackground() {
        const at = yield* currentEpochMillis;

        const seen = Object.fromEntries(
          background.flatMap((work) =>
            isSubagentWork(work) && work.sessionID === sessionID
              ? [[work.childSessionID, at] as const]
              : []
          )
        );

        // A ship whose storage did not answer within the hook's deadline hears nothing here: it reconciles on its own watch.
        const heard =
          Object.keys(seen).length > 0 &&
          ((yield* runsHere(sessionID)) ||
            (yield* storedOnHook(sessionID).pipe(
              Effect.map(({ owned }) => owned),
              pastHookDeadline(false, "the ship reconciles on its own watch")
            )));

        if (heard) {
          yield* deliver(
            replies.hooks,
            sessionID,
            (requestId) => ({ requestId, seen, type: "IDLE" as const }),
            true
          );
        }
      }).pipe(warnUnlessInterrupted("ship idle hook failed"));

    // The synthetic admission only wakes the ship; it does not wait for a model request.
    const renderPlan = ({ sessionID, messages }: SessionContext) =>
      Effect.gen(function* gateContinuation() {
        // A ship whose storage did not answer within the hook's deadline renders nothing into this request.
        if (!(yield* runsHere(sessionID))) {
          const stored = yield* storedOnHook(sessionID).pipe(
            Effect.asSome,
            pastHookDeadline(
              Option.none<Effect.Success<ReturnType<typeof storage.load>>>(),
              "the request goes without the ship's plan"
            )
          );

          if (Option.isNone(stored)) {
            return;
          }

          const { owned, ship } = stored.value;

          if (!owned || !ship?.plan || !isRunning(ship)) {
            return;
          }
        }

        const entries = messages.flatMap((message) =>
          Option.match(asMessageId(message.id), {
            onNone: () => [],
            onSome: (id) => [{ id, userTurn: isUserTurn(message) }],
          })
        );

        const shown = Option.flatten(
          yield* deliver(
            replies.renders,
            sessionID,
            (requestId) => ({
              entries,
              requestId,
              type: "RENDER_PLAN" as const,
            }),
            Option.none<RenderReply>()
          )
        );

        if (Option.isNone(shown)) {
          return;
        }

        const index = messages.findIndex(({ id }) => id === shown.value.id);
        const entry = messages[index];

        if (entry && isUserTurn(entry)) {
          messages[index] = {
            ...entry,
            content: [{ text: shown.value.text, type: "text" }],
          };
        }
      }).pipe(warnUnlessInterrupted("could not render ship continuation"));

    // ---------- recovery ----------
    /** This location's running ships, by session, from the page of plugin storage after `after` and every one after it. */
    const runningFrom = (
      after?: string
    ): Effect.Effect<
      SessionId[],
      Effect.Error<ReturnType<typeof storage.scan>>
    > =>
      storage.scan(after).pipe(
        Effect.flatMap((page) => {
          // Settled records and other locations' need no actor; one that changes is seen next time.
          const running = page.ships.flatMap(({ sessionID, snapshot }) =>
            isRunning(snapshot) && storage.owns(snapshot) ? [sessionID] : []
          );

          return page.next
            ? runningFrom(page.next).pipe(
                Effect.map((rest) => [...running, ...rest])
              )
            : Effect.succeed(running);
        })
      );

    /** This location's running ships, by session, from every page of plugin storage. */
    const runningShips = runningFrom();

    /**
     * The Station's boot: each of this location's running ships gets its actor, whose watch keeps reconciling it. A ship
     * the activation refused (it stood down or closes) fails the boot, which runs again; any other failure is logged.
     */
    const bootRunning = runningShips.pipe(
      warnUnlessInterrupted("could not adopt this location's ships"),
      Effect.flatMap((found) =>
        Effect.forEach(
          found ?? [],
          (sessionID) =>
            office.observe(sessionID).pipe(
              Stream.take(1),
              Stream.runDrain,
              Effect.as(false),
              Effect.catchTag("MailroomClosed", () => Effect.succeed(true)),
              warnUnlessInterrupted(`could not adopt ship in ${sessionID}`),
              Effect.map((refused) => refused === true)
            ),
          { concurrency: IO_CONCURRENCY }
        )
      ),
      Effect.flatMap((refused) =>
        refused.some(Function.identity)
          ? Effect.fail(new MailroomClosed({ key: "this Location's ships" }))
          : Effect.void
      )
    );

    /**
     * The Station's gap: the host's event stream restarted with no replay, so each ship live here and each of this
     * location's running ships reconciles from the host's record once it can, for the callbacks it missed. It never
     * waits for a ship to come up.
     */
    const gap = Effect.gen(function* gap() {
      const ids = new Set([...(yield* office.keys), ...(yield* runningShips)]);

      yield* Effect.forEach(ids, reconcile, {
        concurrency: IO_CONCURRENCY,
        discard: true,
      });
    }).pipe(warnUnlessInterrupted("could not reconcile this location's ships"));

    // ---------- host events ----------
    const terminal = (sessionID: SessionId, at: number, reason?: string) =>
      tell(sessionID, (requestId) => ({
        at,
        reason,
        requestId,
        type: "TERMINAL" as const,
      }));

    const inboxSettled = (
      sessionID: SessionId,
      id: Schema.Schema.Type<typeof MessageIdSchema>,
      delivered: boolean,
      at: number
    ) =>
      tell(sessionID, (requestId) => ({
        at,
        delivered,
        id,
        requestId,
        type: "SETTLED" as const,
      }));

    /**
     * The ship loop's share of each session event dispatch consumes, heard before the review's runs take theirs: done once
     * the session's actor admitted the event, and failed (the Station then marks the ship to reconcile) otherwise.
     */
    const sessionEvent = Match.type<SessionEvent>().pipe(
      Match.discriminatorsExhaustive("type")({
        "session.created": () => Effect.void,
        "session.deleted": ({ data }) =>
          Effect.gen(function* removed() {
            const stored =
              (yield* runsHere(data.sessionID)) ||
              (yield* storage.peek(data.sessionID)) !== undefined;

            if (!stored) {
              return;
            }

            const taken = yield* deliver(
              replies.hooks,
              data.sessionID,
              (requestId) => ({ requestId, type: "DELETED" as const }),
              true
            );

            if (Option.isNone(taken)) {
              return yield* new ShipEventUnheard({ session: data.sessionID });
            }
          }),
        "session.execution.failed": ({ created, data }) =>
          terminal(
            data.sessionID,
            created,
            `The session failed: ${data.error.message}`
          ),
        "session.execution.interrupted": ({ created, data }) => {
          // OpenCode restores suspended executions and jobs after shutdown.
          if (isShutdown(data.reason)) {
            return Effect.void;
          }

          return terminal(
            data.sessionID,
            created,
            isUserStop(data.reason)
              ? "Interrupted by the user."
              : `The session was interrupted (${data.reason}).`
          );
        },
        "session.execution.succeeded": ({ created, data }) =>
          terminal(data.sessionID, created),
        "session.idle": () => Effect.void,
        "session.inbox.cancelled": ({ created, data }) =>
          inboxSettled(data.sessionID, data.inboxID, false, created),
        "session.inbox.delivered": ({ created, data }) =>
          inboxSettled(data.sessionID, data.inboxID, true, created),
        "session.inbox.enqueued": ({ data }) =>
          tell(data.sessionID, (requestId) => ({
            id: data.inboxID,
            kind: inboxKind(data.item),
            requestId,
            type: "ENQUEUED" as const,
          })),
        "session.moved": ({ data }) =>
          hostLocationKey(data.location) === location
            ? Effect.void
            : tell(data.sessionID, (requestId) => ({
                requestId,
                type: "MOVED" as const,
              })),
      })
    );

    const { hook } = yield* bindHostAdapter<never>();

    yield* host.session.hook(
      "experimental.idle",
      hook("shipIdle", function* onIdle(event: SessionIdle) {
        yield* idle(event);
      })
    );
    yield* host.session.hook(
      "context",
      hook("shipContext", function* onContext(event: SessionContext) {
        yield* renderPlan(event);
      })
    );

    return {
      adopt: bootRunning,
      bootRunning,
      command: {
        description:
          "Review, fix, and re-check until the Directive is clean [request, --scope branch|local|repository] | status | pause | resume | stop | forget <pending-id>",
        execute,
        name: "directorate-ship",
      } satisfies CommandDefinition,
      gap,
      reconcile,
      sealed,
      sessionEvent,
    };
  },
  Effect.provide(shipCapabilities)
);
