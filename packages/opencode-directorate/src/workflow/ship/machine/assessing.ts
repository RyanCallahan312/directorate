import { Option } from "effect";

import { AdvanceMode } from "../decision.ts";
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
import { TriggerSchema } from "../job.ts";
import {
  CommandReadingSchema,
  HeldWorkSchema,
  isCommandReading,
} from "../protocol.ts";
import {
  admitted,
  delivered as withDeliveredOwnInput,
  paused,
  unplanned,
  unqueued,
} from "../state.ts";
import { act } from "./command-routing.ts";
import {
  aborted,
  commit,
  finished,
  jobOf,
  restored,
  settleWith,
  continueJob,
} from "./job-routing.ts";
import type { TransferJob } from "./job-routing.ts";
import type { ShipSetup } from "./machine.ts";
import { advance, deliveredOwn, prove } from "./recovery-routing.ts";
import { route } from "./route.ts";

export const blockingState = (setup: ShipSetup, transfer: TransferJob) =>
  setup.createStateConfig("live.progress.preemptible.blocking", {
    invoke: {
      input: ({ context, input }) => ({
        ...input,
        job: jobOf(context),
        sessionID: context.sessionID,
      }),
      onDone: ({ context, event }) => {
        const { input, value } = event.output;

        if (Option.isNone(value)) {
          return transfer(restored(context));
        }

        const hold = value.value;
        const { known, ship } = input;

        if (hold !== undefined) {
          return transfer(
            isBusy(hold)
              ? finished(context)
              : commit(context, paused(known, BLOCKED[hold]))
          );
        }

        return transfer(
          advance(
            context,
            AdvanceMode.make({
              from: ship.plan?.rendered === false ? unplanned(known) : known,
              manual: false,
              pausesOnDefect: false,
            })
          )
        );
      },
      onError: ({ context }) => transfer(aborted(context)),
      src: "blocked",
    },
  });

export const checkpointingState = (setup: ShipSetup, transfer: TransferJob) =>
  setup.createStateConfig("live.progress.preemptible.checkpointing", {
    invoke: {
      input: ({ context, input }) => ({
        ...input,
        job: jobOf(context),
        sessionID: context.sessionID,
      }),
      onDone: ({ context, event }) => {
        const { input, value } = event.output;

        if (Option.isNone(value)) {
          return transfer(restored(context));
        }

        return transfer(
          commit(
            context,
            value.value
              ? unqueued(input.ship, compacted)
              : withDeliveredOwnInput(input.ship, input.id, input.at)
          )
        );
      },
      onError: ({ context }) => transfer(aborted(context)),
      src: "checkpointed",
    },
  });

export const classifyingState = (setup: ShipSetup, transfer: TransferJob) =>
  setup.createStateConfig("live.progress.preemptible.classifying", {
    invoke: {
      input: ({ context, input }) => ({
        ...input,
        job: jobOf(context),
        sessionID: context.sessionID,
      }),
      onDone: ({ context, event }) => {
        const { input, value } = event.output;

        if (Option.isNone(value)) {
          return transfer(restored(context));
        }

        const kind = value.value;
        const { ship } = input;

        if (kind === undefined) {
          return transfer(
            commit(context, paused(ship, unclassified(input.id)))
          );
        }

        return transfer(
          isUserKind(kind)
            ? commit(context, paused(ship, handoff))
            : settleWith(
                context,
                noticeSettled(ship, kind, {
                  at: input.at,
                  delivered: input.delivered,
                  id: input.id,
                })
              )
        );
      },
      onError: ({ context }) => transfer(aborted(context)),
      src: "classified",
    },
  });

export const confirmingState = (setup: ShipSetup, transfer: TransferJob) =>
  setup.createStateConfig("live.progress.preemptible.confirming", {
    invoke: {
      input: ({ context, input }) => ({
        ...input,
        job: jobOf(context),
        sessionID: context.sessionID,
      }),
      onDone: ({ context, event }) => {
        const { input, value } = event.output;

        if (Option.isNone(value)) {
          return transfer(restored(context));
        }

        const submittedShip = admitted(input.ship);
        const { inbox, plan } = submittedShip;

        if (!inbox || !plan) {
          return transfer(commit(context, paused(submittedShip, noProvenance)));
        }

        if (value.value.seen) {
          return transfer(
            prove(context, submittedShip, input.at, input.failed, submittedShip)
          );
        }

        return transfer(
          commit(
            context,
            value.value.superseded
              ? unqueued(submittedShip, value.value.superseded)
              : paused(submittedShip, unconfirmed)
          )
        );
      },
      onError: ({ context }) => transfer(aborted(context)),
      src: "confirmed",
    },
  });

export const inquiringState = (setup: ShipSetup, transfer: TransferJob) =>
  setup.createStateConfig("live.progress.preemptible.inquiring", {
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
          return transfer(restored(context));
        }

        if (value.value) {
          return transfer(
            deliveredOwn(context, input.ship, {
              at: input.at,
              delivered: true,
              id: input.id,
            })
          );
        }

        return transfer(
          TriggerSchema.isAnyOf(["Command"])(trigger)
            ? act(context, trigger.command, trigger.attachments)
            : restored(context)
        );
      },
      onError: ({ context }) => transfer(aborted(context)),
      src: "inquired",
    },
  });

export const loadingState = (setup: ShipSetup, transfer: TransferJob) =>
  setup.createStateConfig("live.progress.preemptible.loading", {
    invoke: {
      input: ({ context }) => ({
        job: jobOf(context),
        sessionID: context.sessionID,
      }),
      onDone: ({ context, event }) => {
        if (Option.isNone(event.output)) {
          return transfer(restored(context));
        }

        const loaded = event.output.value;

        const readView = {
          ...context,
          owned: loaded.owned,
          ship: loaded.ship,
          work: loaded.session
            ? HeldWorkSchema.cases.CheckedCommand.make({
                fromAgent: loaded.session.fromAgent,
                job: jobOf(context),
              })
            : context.work,
        };

        const reading = route(readView, loaded);

        return transfer(
          isCommandReading(reading)
            ? CommandReadingSchema.match(reading, {
                Act: ({ attachments, command }) =>
                  act(readView, command, attachments),
                Inquire: ({ at, id, ship }) =>
                  continueJob(readView, {
                    input: { at, id, ship },
                    intent: "ProbeOwnInput",
                  }),
                Refuse: ({ refusal }) =>
                  continueJob(readView, {
                    input: { refusal },
                    intent: "RefuseCommand",
                  }),
              })
            : reading
        );
      },
      onError: ({ context }) => transfer(aborted(context)),
      src: "load",
    },
  });
