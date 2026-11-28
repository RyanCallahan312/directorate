// The Ship Office: this activation's front for its Ship actors, one per ship session, claimed process-wide as
// `ship:<sessionID>`. Commands and new seals ask the session's actor through the Mailroom, FIFO, within a tool's
// deadline. Host events, the idle hook, and a model request's render go straight to the live actor instead, never
// behind a job in flight, and wait at most a hook's deadline: the actor admits each in any state (a render in its
// `context` region, an event into its inbox), so a sender that stops waiting loses nothing, and the ordered event
// consumer still hears the ship finish an event before the review takes its share whenever the ship is quick enough.
// `status` reads the live actor's committed ship, or plugin storage when none runs here, and never waits at all.
import type {
  CommandDefinition,
  CommandInvocation,
} from "@opencode/plugin/effect/command";
import type {
  SessionContext,
  SessionIdle,
} from "@opencode/plugin/effect/session";
import { createEffectActor, sendAndAwait, waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import {
  Clock,
  Deferred,
  Effect,
  Exit,
  Match,
  Option,
  Schema,
  Stream,
} from "effect";

import { Liaison } from "../../feature/agents/agent.ts";
import type { SessionEvent } from "../../feature/dispatch/dispatch.ts";
import { recover } from "../../platform/error.ts";
import { MessageIdSchema } from "../../platform/host-id.ts";
import type { SessionId } from "../../platform/host-id.ts";
import type { Channel, RequestId } from "../../platform/platform.ts";
import {
  adapter,
  HOOK_DEADLINE,
  Host,
  isShutdown,
  isUserStop,
  locationKey,
  Mailroom,
  RequestIdSchema,
  shipClaim,
} from "../../platform/platform.ts";
import type { Seal } from "../../seal/record.ts";
import type { ReviewScope } from "../review/request.ts";
import type { ShipId } from "../review/ship-link.ts";
import { shipMachine } from "./actor.ts";
import {
  describe,
  hasAttachments,
  isStatus,
  parseShipCommand,
  refusesAttachments,
  ShipCommandRefused,
  ShipStatus,
} from "./command.ts";
import { inboxKind, isSubagentWork, isUserTurn } from "./evidence.ts";
import { ShipDesk, STORAGE_DEADLINE } from "./logic.ts";
import type { RenderReply } from "./logic.ts";
import type { ShipState } from "./state.ts";
import { isRunning } from "./state.ts";

const asMessageId = Schema.decodeUnknownOption(MessageIdSchema);

/** What `status` shows for `ship`, as a refusal its caller reads. */
const statusOf = (ship: ShipState | undefined) =>
  new ShipStatus({
    message: ship ? describe(ship) : "No Directorate ship in this session.",
  });

export const registerShip = Effect.fn("Ship.register")(
  function* registerShip() {
    const host = yield* Host;
    const mailroom = yield* Mailroom;
    const desk = yield* ShipDesk;
    const { replies, storage } = desk;
    const { location } = storage;
    const run = { boot: desk.boot, location, pid: desk.pid };

    /**
     * This activation's live Ship actors, by session: a render, a host event, or the idle hook reaches one without
     * queueing behind its job, which the Mailroom's Office (its `ask` and `tell` take the key's FIFO permit) cannot
     * offer. Each entry lives in its actor's Pump Scope and goes when that Scope closes (the actor stopped, yielded, or
     * ended), so after a handover this map never serves the stopped actor: the next send hydrates a fresh one, claiming
     * the ship back. Only `direct` reads it to send; once the Office offers a send that does not queue, `direct` is it.
     */
    const live = new Map<SessionId, EffectActor<typeof shipMachine>>();

    let sent = 0;

    const office = yield* mailroom.office({
      accepted: (snapshot) => snapshot.context.accepted,
      busy: (snapshot) => snapshot.hasTag("busy"),
      cancel: (requestId) => ({ requestId, type: "cancel" as const }),
      claim: shipClaim,
      hydrate: (sessionID: SessionId) =>
        Effect.gen(function* hydrate() {
          const { owned, ship } = yield* storage.load(sessionID);
          const intent = yield* storage.intent(sessionID);

          const actor = yield* createEffectActor(shipMachine, {
            input: {
              attaching: Option.isSome(intent),
              owned,
              run,
              sessionID,
              ship,
            },
          }).pipe(Effect.provideService(ShipDesk, desk));

          live.set(sessionID, actor);

          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (live.get(sessionID) === actor) {
                live.delete(sessionID);
              }
            })
          );

          return actor;
        }),
      yielding: () => ({ type: "YIELD" as const }),
    });

    /** Whether this activation should hand the session's events to a Ship actor: one runs here, or the ship is this location's. */
    const wanted = (sessionID: SessionId) =>
      live.has(sessionID)
        ? Effect.succeed(true)
        : storage.load(sessionID).pipe(Effect.map(({ owned }) => owned));

    type ShipEvent = Parameters<typeof office.tell>[1];

    /**
     * Sends `event` straight to the session's live actor here, not behind the job its Office serves: false when no actor
     * runs here or it stopped first. The one seam the Office's own direct send would replace.
     */
    const direct = (sessionID: SessionId, event: ShipEvent) =>
      Effect.suspend(() => {
        const actor = live.get(sessionID);

        return actor
          ? sendAndAwait(actor, event).pipe(
              Effect.as(true),
              Effect.catchTags({
                ActorStoppedError: () => Effect.succeed(false),
                EventRejectedError: () => Effect.succeed(false),
              })
            )
          : Effect.succeed(false);
      });

    /**
     * Sends the session's actor `event(requestId)` with `direct`, starting the actor first if none runs here, and waits
     * on `channel` for its answer, for the actor to stop, or for a hook's deadline, whichever comes first. The actor
     * admits the event in any state, so a deadline that passes loses nothing: the actor still takes it up in turn.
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

      return Effect.gen(function* delivering() {
        if (!live.has(sessionID)) {
          yield* office
            .observe(sessionID)
            .pipe(Stream.take(1), Stream.runDrain);
        }

        const actor = live.get(sessionID);
        const reply = yield* channel.open(requestId);

        if (!actor || !(yield* direct(sessionID, event(requestId)))) {
          return none;
        }

        return yield* Effect.raceFirst(
          Deferred.await(reply).pipe(
            Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : none))
          ),
          waitFor(actor, () => false).pipe(Effect.ignore, Effect.as(none))
        );
      }).pipe(
        Effect.timeoutOption(HOOK_DEADLINE),
        Effect.map(Option.getOrElse(() => none)),
        Effect.ensuring(channel.forget(requestId))
      );
    };

    /** Hands the session's actor a host event, if the ship is this activation's to drive. */
    const tell = (
      sessionID: SessionId,
      label: string,
      event: (requestId: RequestId) => ShipEvent
    ) =>
      Effect.gen(function* told() {
        if (yield* wanted(sessionID)) {
          yield* deliver(replies.hooks, sessionID, event, true);
        }
      }).pipe(recover(label));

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
            : yield* office.peek(sessionID);

          return yield* statusOf(
            Option.isSome(stored)
              ? stored.value.ship
              : Option.getOrUndefined(held)?.context.ship
          );
        }

        const asked: Parameters<typeof desk.invocations.delete>[0][] = [];

        return yield* office
          .ask(replies.commands, sessionID, (requestId) => {
            asked.push(requestId);
            desk.invocations.set(requestId, { delivery, prompt, sessionID });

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
                  desk.invocations.delete(requestId);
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
    }, recover("could not associate seal with ship"));

    // ---------- hooks ----------
    // Only idle observes background work. Ordered parent inbox deliveries consume its completion notices.
    const idle = ({ sessionID, background }: SessionIdle) =>
      Effect.gen(function* observeBackground() {
        const at = yield* Clock.currentTimeMillis;

        const seen = Object.fromEntries(
          background.flatMap((work) =>
            isSubagentWork(work) && work.sessionID === sessionID
              ? [[work.childSessionID, at] as const]
              : []
          )
        );

        if (Object.keys(seen).length && (yield* wanted(sessionID))) {
          yield* deliver(
            replies.hooks,
            sessionID,
            (requestId) => ({ requestId, seen, type: "IDLE" as const }),
            true
          );
        }
      }).pipe(recover("ship idle hook failed"));

    // The synthetic admission only wakes the ship; it does not wait for a model request.
    const renderPlan = ({ sessionID, messages }: SessionContext) =>
      Effect.gen(function* gateContinuation() {
        if (!live.has(sessionID)) {
          const { owned, ship } = yield* storage.load(sessionID);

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

        const shown = yield* deliver(
          replies.renders,
          sessionID,
          (requestId) => ({ entries, requestId, type: "RENDER_PLAN" as const }),
          Option.none<RenderReply>()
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
      }).pipe(recover("could not render ship continuation"));

    // ---------- recovery ----------
    /** This location's running ships, by session, from every page of plugin storage. */
    const runningShips = Effect.gen(function* runningShips() {
      const found: SessionId[] = [];
      let after: string | undefined;

      do {
        const page = yield* storage.scan(after);

        for (const { sessionID, snapshot } of page.ships) {
          // Settled records and other locations' need no actor; one that changes is seen next time.
          if (isRunning(snapshot) && storage.owns(snapshot)) {
            found.push(sessionID);
          }
        }

        after = page.next;
      } while (after);

      return found;
    });

    /** The Station's boot: each of this location's running ships gets its actor, whose watch keeps reconciling it. */
    const adopt = runningShips.pipe(
      Effect.flatMap((found) =>
        Effect.forEach(
          found,
          (sessionID) =>
            office
              .observe(sessionID)
              .pipe(
                Stream.take(1),
                Stream.runDrain,
                recover(`could not adopt ship in ${sessionID}`)
              ),
          { discard: true }
        )
      ),
      recover("could not adopt this location's ships")
    );

    /**
     * The Station's gap: the host's event stream restarted with no replay, so each ship live here and each of this
     * location's running ships reconciles from the host's record once it can, for the callbacks it missed.
     */
    const gap = Effect.gen(function* gap() {
      const ids = new Set([...(yield* office.keys), ...(yield* runningShips)]);

      yield* Effect.forEach(
        ids,
        (sessionID) =>
          office
            .tell(sessionID, { type: "RECONCILE" as const })
            .pipe(recover(`could not reconcile ship in ${sessionID}`)),
        { discard: true }
      );
    }).pipe(recover("could not reconcile this location's ships"));

    // ---------- host events ----------
    const terminal = (sessionID: SessionId, at: number, reason?: string) =>
      tell(
        sessionID,
        "could not settle ship session execution",
        (requestId) => ({
          at,
          reason,
          requestId,
          type: "TERMINAL" as const,
        })
      );

    const inboxSettled = (
      sessionID: SessionId,
      id: Schema.Schema.Type<typeof MessageIdSchema>,
      delivered: boolean,
      at: number
    ) =>
      tell(sessionID, "could not handle ship inbox delivery", (requestId) => ({
        at,
        delivered,
        id,
        requestId,
        type: "SETTLED" as const,
      }));

    /** The ship loop's share of each session event dispatch consumes, heard before the review's runs take theirs. */
    const sessionEvent = Match.type<SessionEvent>().pipe(
      Match.discriminatorsExhaustive("type")({
        "session.created": () => Effect.void,
        "session.deleted": ({ data }) =>
          Effect.gen(function* removed() {
            const stored = live.has(data.sessionID)
              ? true
              : (yield* storage.peek(data.sessionID)) !== undefined;

            if (stored) {
              yield* deliver(
                replies.hooks,
                data.sessionID,
                (requestId) => ({ requestId, type: "DELETED" as const }),
                true
              );
            }
          }).pipe(recover("could not remove ship for deleted session")),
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
          tell(
            data.sessionID,
            "could not record ship inbox enqueue",
            (requestId) => ({
              id: data.inboxID,
              kind: inboxKind(data.item),
              requestId,
              type: "ENQUEUED" as const,
            })
          ),
        "session.moved": ({ data }) =>
          locationKey(data.location) === location
            ? Effect.void
            : tell(
                data.sessionID,
                "could not pause ship after moving session",
                (requestId) => ({ requestId, type: "MOVED" as const })
              ),
      })
    );

    const { hook } = yield* adapter<never>();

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
      adopt,
      command: {
        description:
          "Review, fix, and re-check until the Directive is clean [request, --scope branch|local|repository] | status | pause | resume | stop | forget <pending-id>",
        execute,
        name: "directorate-ship",
      } satisfies CommandDefinition,
      gap,
      sealed,
      sessionEvent,
    };
  },
  Effect.provide(ShipDesk.layer)
);
