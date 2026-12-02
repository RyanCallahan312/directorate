import { Option } from "effect";

import {
  assessReconciliation,
  isTraced,
  ReconcileDecisionSchema,
  relinked,
} from "../handoff.ts";
import {
  delivered,
  isWaiting as awaitsRecordedOwnDelivery,
  paused,
} from "../state.ts";
import {
  aborted,
  applyCommitted,
  commit,
  finished,
  jobOf,
  restored,
  settleWith,
  continueJob,
} from "./job-routing.ts";
import type { TransferJob } from "./job-routing.ts";
import type { ShipSetup } from "./machine.ts";
import { prove, recovered, succeeded } from "./recovery-routing.ts";

export const attachingState = (setup: ShipSetup, transfer: TransferJob) =>
  setup.createStateConfig("live.progress.preemptible.attaching", {
    invoke: {
      input: ({ context, input }) => ({
        job: jobOf(context),
        seal: input.seal,
        sessionID: context.sessionID,
        write: input.write,
      }),
      onDone: ({ context, event }) => {
        const { failure, input } = event.output;

        return transfer(
          failure === undefined
            ? continueJob(
                { ...context, attachPending: false },
                { input: { write: input.write }, intent: "LinkSeal" }
              )
            : continueJob(context, {
                input: { seal: input.seal, why: failure },
                intent: "RepairAttach",
              })
        );
      },
      onError: ({ context }) => transfer(aborted(context)),
      src: "attached",
    },
  });

export const attributingState = (setup: ShipSetup, transfer: TransferJob) =>
  setup.createStateConfig("live.progress.preemptible.attributing", {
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

        const { proof, written } = value.value;
        const current = applyCommitted(context, written);
        const ship = written?.ship ?? input.ship;

        if (isTraced(proof)) {
          const known = awaitsRecordedOwnDelivery(ship)
            ? delivered(ship, proof.origin, input.at)
            : ship;

          return transfer(
            proof.reason
              ? commit(current, paused(known, proof.reason))
              : succeeded(current, known)
          );
        }

        return transfer(
          input.terminal && !awaitsRecordedOwnDelivery(ship)
            ? succeeded(current, ship)
            : settleWith(current, input.fallback)
        );
      },
      onError: ({ context }) => transfer(aborted(context)),
      src: "attribution",
    },
  });

export const provingState = (setup: ShipSetup, transfer: TransferJob) =>
  setup.createStateConfig("live.progress.preemptible.proving", {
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

        const { proof, written } = value.value;

        return transfer(
          recovered(
            applyCommitted(context, written),
            written?.ship ?? input.ship,
            proof
          )
        );
      },
      onError: ({ context }) => transfer(aborted(context)),
      src: "recovery",
    },
  });

export const reconcilingState = (setup: ShipSetup, transfer: TransferJob) =>
  setup.createStateConfig("live.progress.preemptible.reconciling", {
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

        const { ship } = input;

        const decision = assessReconciliation(
          ship,
          context.run.boot,
          value.value,
          input.at
        );

        return transfer(
          ReconcileDecisionSchema.match(decision, {
            ConfirmAdmission: () =>
              continueJob(context, {
                input: { at: input.at, failed: input.failed, ship },
                intent: "ConfirmAdmission",
              }),
            ProveTurn: () => prove(context, ship, input.at, input.failed),
            Relocate: ({ write }) => commit(context, write),
            Wait: () => finished(context),
          })
        );
      },
      onError: ({ context }) => transfer(aborted(context)),
      src: "probed",
    },
  });

export const repairingState = (setup: ShipSetup, transfer: TransferJob) =>
  setup.createStateConfig("live.progress.preemptible.repairing", {
    invoke: {
      input: ({ context, input }) => ({
        job: jobOf(context),
        seal: input.seal,
        sessionID: context.sessionID,
        ship: context.owned ? context.ship?.id : undefined,
        why: input.why,
      }),
      onDone: ({ context, event }) => {
        const { input, value: completedProbe } = event.output;

        if (Option.isNone(completedProbe)) {
          return transfer(restored({ ...context, attachPending: true }));
        }

        const { failure, write } = relinked(
          context.owned ? context.ship : undefined,
          input.seal,
          completedProbe.value,
          input.why
        );

        return transfer(
          continueJob(
            { ...context, attachPending: false },
            { input: { failure, write }, intent: "LinkSeal" }
          )
        );
      },
      onError: ({ context }) => transfer(aborted(context)),
      src: "repaired",
    },
  });
