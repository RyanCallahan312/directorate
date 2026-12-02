import { Predicate, Result } from "effect";

import type { EpochMillis } from "../../../platform/stored.ts";
import { parseRequest } from "../../review/request.ts";
import { assessTerminal, TerminalEvidence } from "../decision.ts";
import { handoff } from "../evidence.ts";
import {
  cancelled,
  isUserKind,
  noticeSettled,
  relocated,
  yieldsTo,
} from "../handoff.ts";
import type { Settled } from "../handoff.ts";
import { TriggerSchema, VerdictSchema } from "../job.ts";
import type {
  EnqueuedTrigger,
  SealedTrigger,
  TerminalTrigger,
  Verdict,
} from "../job.ts";
import type { Context, LoadedShip, MessageID } from "../protocol.ts";
import type { ShipState } from "../state.ts";
import {
  appendSealToChain,
  awaited,
  delivered as withDeliveredOwnInput,
  isShipComplete,
  isFinishStep,
  isReviewStep,
  isShipRunning,
  noticeQueued,
  paused,
  rechecks,
  unplanned,
  unqueued as pausedWithoutPendingInput,
} from "../state.ts";
import { commanded } from "./command-routing.ts";
import {
  commit,
  finished,
  jobOf,
  settleWith,
  continueJob,
} from "./job-routing.ts";

export const deliveredOwn = (
  context: Context,
  ship: ShipState,
  { at, id }: Pick<Settled, "at" | "id">
) =>
  ship.plan?.id === id
    ? continueJob(context, {
        input: { at, id, plan: ship.plan, ship },
        intent: "CheckCheckpoint",
      })
    : commit(context, withDeliveredOwnInput(ship, id, at));

const settledInbox = (
  context: Context,
  localShip: ShipState | undefined,
  event: Settled
) => {
  if (!localShip) {
    return finished(context);
  }

  const { [event.id]: enqueuedKind, ...remainingQueuedKinds } = context.kinds;
  const current = { ...context, kinds: remainingQueuedKinds };

  if (localShip.inbox?.id === event.id) {
    if (localShip.inbox.deliveredAt !== undefined) {
      return finished(current);
    }

    return event.delivered
      ? deliveredOwn(current, localShip, event)
      : commit(current, pausedWithoutPendingInput(localShip, cancelled));
  }

  const notice = localShip.notices?.[event.id];
  const kind = enqueuedKind ?? (notice ? { child: notice } : undefined);

  if (event.delivered && yieldsTo(localShip)) {
    if (kind === undefined) {
      return continueJob(current, {
        input: { ...event, ship: localShip },
        intent: "ClassifyDelivery",
      });
    }

    if (isUserKind(kind)) {
      return commit(current, paused(localShip, handoff));
    }
  }

  return settleWith(current, noticeSettled(localShip, kind, event));
};

const enqueuedInbox = (
  context: Context,
  localRunningShip: ShipState | undefined,
  { id: queuedInboxId, kind: queuedKind }: EnqueuedTrigger
) => {
  if (!localRunningShip) {
    return finished(context);
  }

  const current = {
    ...context,
    kinds: { ...context.kinds, [queuedInboxId]: queuedKind },
  };

  return Predicate.isObject(queuedKind)
    ? commit(
        current,
        noticeQueued(localRunningShip, queuedInboxId, queuedKind.child)
      )
    : finished(current);
};

export const terminal = (
  context: Context,
  trigger: TerminalTrigger,
  readAt: typeof EpochMillis.Type
) => {
  const ship = context.owned ? context.ship : undefined;

  return TerminalEvidence.match(
    assessTerminal(ship, context.run.boot, trigger),
    {
      Attribute: ({ evidence }) =>
        continueJob(context, {
          input: { ...evidence, terminal: true },
          intent: "AttributeTurn",
        }),
      Ignore: () => finished(context),
      Pause: ({ ship: write }) => commit(context, write),
      Reconcile: ({ failed, ship: prior }) =>
        continueJob(context, {
          input: { at: readAt, failed, ship: prior },
          intent: "ReadHostSession",
        }),
    }
  );
};

const sealedFor = (context: Context, trigger: SealedTrigger) => {
  const state = context.owned ? context.ship : undefined;

  if (!state || isShipComplete(state)) {
    return finished(context);
  }

  const tip = state.chain.at(-1);

  if (trigger.ship) {
    if (trigger.ship !== state.id || tip || !isReviewStep(state.step)) {
      return finished(context);
    }

    const request = Result.getOrUndefined(parseRequest(state.request));
    const requestedScope = request?.scope;

    const scopeMismatch =
      requestedScope !== undefined && trigger.scope !== requestedScope;

    if (!request || scopeMismatch) {
      return commit(
        context,
        paused(
          state,
          "The initial ship seal did not use its requested --scope."
        )
      );
    }
  } else if (
    !tip ||
    trigger.recheckOf !== tip ||
    !(isFinishStep(state.step) || rechecks(state.step, tip))
  ) {
    return finished(context);
  }

  return continueJob(context, {
    input: {
      seal: trigger.seal,
      write: appendSealToChain(state, trigger.seal),
    },
    intent: "AttachSeal",
  });
};

export const rendered = (
  context: Context,
  running: ShipState | undefined,
  plan: typeof MessageID.Type,
  verdict: Verdict
) => {
  const current = running?.plan?.id === plan ? running : undefined;

  if (!current) {
    return finished(context);
  }

  return VerdictSchema.match(verdict, {
    Pause: ({ reason }) => commit(context, paused(current, reason)),
    Unplan: () =>
      current.plan?.rendered
        ? finished(context)
        : commit(context, unplanned(current)),
    Unqueue: ({ reason }) =>
      commit(context, pausedWithoutPendingInput(current, reason)),
  });
};

export const route = (context: Context, loaded: LoadedShip) => {
  const { attaching, now: readAt } = loaded;
  const localShip = context.owned ? context.ship : undefined;

  const localRunningShip =
    localShip && isShipRunning(localShip) ? localShip : undefined;

  return TriggerSchema.match(jobOf(context).trigger, {
    Command: (trigger) => commanded(context, trigger, loaded),
    Deleted: () => finished(context),
    Enqueued: (trigger) => enqueuedInbox(context, localRunningShip, trigger),
    Idle: ({ seen }) =>
      localRunningShip && Object.keys(seen).length
        ? commit(context, awaited(localRunningShip, seen))
        : finished(context),
    Moved: () =>
      localRunningShip
        ? commit(context, paused(localRunningShip, relocated))
        : finished(context),
    Reconcile: ({ failed }) => {
      if (attaching !== undefined) {
        return continueJob(
          {
            ...context,
            due: {
              reconcile:
                context.due.reconcile || localRunningShip !== undefined,
            },
          },
          { input: { seal: attaching }, intent: "RepairAttach" }
        );
      }

      return localRunningShip
        ? continueJob(context, {
            input: { at: readAt, failed, ship: localRunningShip },
            intent: "ReadHostSession",
          })
        : finished(context);
    },
    Rendered: ({ plan, verdict }) =>
      rendered(context, localRunningShip, plan, verdict),
    Sealed: (trigger) => sealedFor(context, trigger),
    Settled: ({ at, delivered, id }) =>
      settledInbox(context, localShip, { at, delivered, id }),
    Terminal: (trigger) => terminal(context, trigger, readAt),
  });
};
