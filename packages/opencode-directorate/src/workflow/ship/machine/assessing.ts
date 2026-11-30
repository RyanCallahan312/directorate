import { Option } from "effect";

import {
  BLOCKED,
  compacted,
  handoff,
  isBusy,
  noProvenance,
} from "../evidence.ts";
import {
  isUserKind,
  noticeSettled,
  unclassified,
  unconfirmed,
} from "../handoff.ts";
import { AdvanceMode, TriggerSchema } from "../logic.ts";
import { CommandReadingSchema, isCommandReading } from "../protocol.ts";
import { admitted, delivered, paused, unplanned, unqueued } from "../state.ts";
import { act } from "./command-routing.ts";
import {
  aborted,
  commit,
  finished,
  jobOf,
  restored,
  settleWith,
} from "./job-routing.ts";
import type { ShipSetup } from "./machine.ts";
import { advance, deliveredOwn, prove } from "./recovery-routing.ts";
import { route } from "./route.ts";

export const blockingState = (setup: ShipSetup) =>
  setup.createStateConfig("live.progress.preemptible.blocking", {
    /** The proven turn succeeded: an awaited subagent or the review's Liaison may still hold the next step back. */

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
            from: ship.plan?.rendered === false ? unplanned(known) : known,
            manual: false,
            pausesOnDefect: false,
          })
        );
      },
      onError: ({ context }) => aborted(context),
      src: "blocked",
    },
  });

export const checkpointingState = (setup: ShipSetup) =>
  setup.createStateConfig("live.progress.preemptible.checkpointing", {
    /** The ship's own marker was delivered: a checkpoint may already hide it. */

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
  });

export const classifyingState = (setup: ShipSetup) =>
  setup.createStateConfig("live.progress.preemptible.classifying", {
    /** A delivered input of unknown kind: the user's hands control back, a notice may wake the ship. */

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
          return commit(context, paused(ship, unclassified(input.id)));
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
  });

export const confirmingState = (setup: ShipSetup) =>
  setup.createStateConfig("live.progress.preemptible.confirming", {
    /** Recover a proven admission, but never reissue an input that may have been cancelled. */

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
  });

export const inquiringState = (setup: ShipSetup) =>
  setup.createStateConfig("live.progress.preemptible.inquiring", {
    /** A command checks first whether the input it still names as queued was delivered unseen. */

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
  });

export const loadingState = (setup: ShipSetup) =>
  setup.createStateConfig("live.progress.preemptible.loading", {
    /** Reads the stored ship for the job just admitted, then routes it. */

    invoke: {
      input: ({ context }) => ({
        job: jobOf(context),
        sessionID: context.sessionID,
      }),
      onDone: ({ context, event }) => {
        if (Option.isNone(event.output)) {
          return {
            context: { ...context, job: undefined },
            target: "#ship.live.progress.restore",
          } as const;
        }

        const loaded = event.output.value;

        const current = {
          ...context,
          fromAgent: loaded.session?.fromAgent ?? false,
          now: loaded.now,
          owned: loaded.owned,
          ship: loaded.ship,
        };

        const reading = route(
          current,
          loaded.session?.elsewhere ?? false,
          loaded.attaching
        );

        return isCommandReading(reading)
          ? CommandReadingSchema.match(reading, {
              Act: ({ attachments, command }) =>
                act(current, command, attachments),
              Inquire: ({ at, id, ship }) =>
                ({
                  context: current,
                  input: { at, id, ship },
                  target: "#ship.live.progress.inquiring",
                }) as const,
              Refuse: ({ refusal }) =>
                ({
                  context: current,
                  input: { refusal },
                  target: "#ship.live.progress.refusing",
                }) as const,
            })
          : reading;
      },
      onError: ({ context }) => aborted(context),
      src: "load",
    },
  });
