import type {
  CommandDefinition,
  CommandInvocation,
} from "@opencode/plugin/effect/command";
import type {
  SessionContext,
  SessionIdle,
} from "@opencode/plugin/effect/session";
import { Effect, Option } from "effect";

import { Liaison } from "../../feature/agents/agent.ts";
import { warnUnlessInterrupted } from "../../platform/error.ts";
import {
  bindHostAdapter,
  Host,
  Mailroom,
  WriterCarryover,
} from "../../platform/platform.ts";
import type { RequestId } from "../../platform/platform.ts";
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
import { ShipDesk, ShipReplies } from "./desk.ts";
import { shipCapabilities } from "./logic.ts";
import { committedShip } from "./machine/selectors.ts";
import { idleShip, renderShipPlan } from "./office/hooks.ts";
import { routeHostEvents } from "./office/host-events.ts";
import { shipRecovery } from "./office/recovery.ts";
import { directDelivery, registerWriters } from "./office/writers.ts";
import type { ShipWriters } from "./office/writers.ts";
import type { ShipState } from "./state.ts";
import { ShipStore, STORAGE_DEADLINE } from "./storage.ts";

export { ShipEventUnheard } from "./office/host-events.ts";

const statusOf = (ship: ShipState | undefined) =>
  new ShipStatus({
    message: ship ? describe(ship) : "No Directorate ship in this session.",
  });

const shipCommand =
  (
    { ask, peekWith }: Pick<ShipWriters["actors"], "ask" | "peekWith">,
    storage: Pick<ShipStore["Service"], "load">,
    invocations: ShipDesk["Service"]["invocations"],
    commands: ShipReplies["Service"]["commands"]
  ) =>
  ({ sessionID, prompt, delivery }: CommandInvocation) =>
    Effect.gen(function* runCommand() {
      const raw = prompt.text;
      const command = parseShipCommand(raw);

      if (refusesAttachments(command) && hasAttachments(prompt)) {
        return yield* new ShipCommandRefused({
          message: `The ${raw.trim().toLowerCase()} command does not accept attachments. Run it without attachments.`,
        });
      }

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
          : yield* peekWith(sessionID, committedShip);

        return yield* statusOf(
          Option.isSome(stored)
            ? stored.value.ship
            : Option.getOrUndefined(held)
        );
      }

      const asked: RequestId[] = [];

      return yield* ask(commands, sessionID, (requestId) => {
        asked.push(requestId);
        invocations.retain(requestId, { delivery, prompt, sessionID });

        return {
          attachments: hasAttachments(prompt),
          command,
          requestId,
          type: "COMMAND" as const,
        };
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            for (const requestId of asked) {
              invocations.forget(requestId);
            }
          })
        )
      );
    });

const sealCreated = (
  host: Pick<Host["Service"], "session">,
  { actors, wanted }: Pick<ShipWriters, "actors" | "wanted">,
  events: ShipReplies["Service"]["events"]
) =>
  Effect.fn("Ship.sealed")(function* sealed(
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

    yield* actors.ask(events, parentID, (requestId) => ({
      recheckOf: seal.recheckOf,
      requestId,
      scope,
      seal: seal.id,
      ship: shipID,
      type: "SEALED" as const,
    }));
  }, warnUnlessInterrupted("could not associate seal with ship"));

export const registerShip = Effect.fn("Ship.register")(
  function* registerShip() {
    const host = yield* Host;
    const mailroom = yield* Mailroom;
    const carryover = yield* WriterCarryover;
    const desk = yield* ShipDesk;
    const replies = yield* ShipReplies;
    const storage = yield* ShipStore;
    const registered = yield* registerWriters(storage, carryover);

    const writers = {
      ...registered,
      deliver: directDelivery(registered.actors, mailroom.epoch),
    };

    const sealed = sealCreated(host, writers, replies.events);
    const idle = idleShip(writers, storage, replies.hooks);
    const renderPlan = renderShipPlan(writers, storage, replies.renders);

    const {
      bootRunning: adoptLocalRunningShips,
      gap,
      reconcile,
    } = shipRecovery(writers, storage, carryover, mailroom);

    const sessionEvent = routeHostEvents(writers, storage, replies.hooks);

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
      adopt: adoptLocalRunningShips,
      bootRunning: adoptLocalRunningShips,
      command: {
        description:
          "Review, fix, and re-check until the Directive is clean [request, --scope branch|local|repository] | status | pause | resume | stop | forget <pending-id>",
        execute: shipCommand(
          writers.actors,
          storage,
          desk.invocations,
          replies.commands
        ),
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
