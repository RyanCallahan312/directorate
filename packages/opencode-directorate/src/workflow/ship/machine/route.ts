import { Predicate, Result } from "effect";

import { parseRequest } from "../../review/request.ts";
import { handoff } from "../evidence.ts";
import {
  cancelled,
  drove,
  isUserKind,
  noticeSettled,
  relocated,
  yieldsTo,
} from "../handoff.ts";
import type { Settled } from "../handoff.ts";
import { TriggerSchema, VerdictSchema } from "../logic.ts";
import type { Verdict, SealedTrigger, TriggerFields } from "../logic.ts";
import type { Context, MessageID } from "../protocol.ts";
import type { ShipState } from "../state.ts";
import {
  attached as joined,
  awaited,
  hostFailed,
  isComplete,
  isFinishStep,
  isReviewStep,
  isRunning,
  isWaiting,
  noticeQueued,
  paused,
  rechecks,
  unplanned,
  unqueued,
} from "../state.ts";
import { commanded } from "./command-routing.ts";
import { commit, finished, jobOf, settleWith } from "./job-routing.ts";
import { deliveredOwn } from "./recovery-routing.ts";

/** An inbox item settled. The ship's own input settles whatever its status; another may hand control back. */
const settledInbox = (context: Context, event: Settled) => {
  const ship = context.owned ? context.ship : undefined;

  if (!ship) {
    return finished(context);
  }

  const { [event.id]: taken, ...kinds } = context.kinds;
  const current = { ...context, kinds };

  if (ship.inbox?.id !== event.id) {
    const notice = ship.notices?.[event.id];
    const kind = taken ?? (notice ? { child: notice } : undefined);

    if (event.delivered && yieldsTo(ship)) {
      if (kind === undefined) {
        return {
          context: current,
          input: { ...event, ship },
          target: "#ship.live.progress.classifying",
        } as const;
      }

      if (isUserKind(kind)) {
        return commit(current, paused(ship, handoff));
      }
    }

    return settleWith(current, noticeSettled(ship, kind, event));
  }

  if (ship.inbox.deliveredAt !== undefined) {
    return finished(current);
  }

  if (!event.delivered) {
    return commit(current, unqueued(ship, cancelled));
  }

  // The primary hook can run before the stream supplies proof of exact promotion.
  return deliveredOwn(current, ship, event);
};

/** The session's execution ended at `at`, failing for `reason` if it did not succeed. */
export const terminal = (
  context: Context,
  at: typeof TriggerFields.terminal.at.Type,
  reason: string | undefined
) => {
  const ship = context.owned ? context.ship : undefined;

  if (!ship || !isRunning(ship)) {
    return finished(context);
  }

  // This instance did not see the whole turn: the host's record decides, including how the turn ended.
  if (ship.boot !== context.run.boot) {
    return {
      context,
      input: { at: context.now, failed: reason, ship },
      target: "#ship.live.progress.reconciling",
    } as const;
  }

  // The host does not attribute a busy period to any one queued input, but its history may show the input was promoted,
  // its delivery callback missed, and how its turns ended; otherwise the outcome is only noted.
  if (isWaiting(ship)) {
    return {
      context,
      input: {
        at,
        failed: reason,
        fallback: reason === undefined ? undefined : hostFailed(ship, reason),
        ship,
        terminal: true,
      },
      target: "#ship.live.progress.attributing",
    } as const;
  }

  if (!drove(ship, at)) {
    return finished(context);
  }

  if (reason !== undefined) {
    return commit(context, paused(ship, reason));
  }

  // A success is attributed only if no turn since the input failed unseen and no user's input came after it.
  return {
    context,
    input: { at, ship, terminal: true },
    target: "#ship.live.progress.attributing",
  } as const;
};

/** A new seal its Liaison sealed for the ship: the kickoff's first review, or the exact re-check of its tip. */
const sealedFor = (context: Context, trigger: SealedTrigger) => {
  const state = context.owned ? context.ship : undefined;

  if (!state || isComplete(state)) {
    return finished(context);
  }

  const tip = state.chain.at(-1);

  if (trigger.ship) {
    if (trigger.ship !== state.id || tip || !isReviewStep(state.step)) {
      return finished(context);
    }

    const request = parseRequest(state.request);

    if (
      Result.isFailure(request) ||
      (request.success.scope && trigger.scope !== request.success.scope)
    ) {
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

  // The seal names its ship first, so the review stays the ship's even once this record is stopped or replaced.
  return {
    context,
    input: { seal: trigger.seal, write: joined(state, trigger.seal) },
    target: "#ship.live.progress.attaching",
  } as const;
};

/** Writes a render's verdict onto the ship as stored, if it still runs that plan; one rendered since keeps it. */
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
    Unqueue: ({ reason }) => commit(context, unqueued(current, reason)),
  });
};

/**
 * Routes the job just read: each trigger as the old callbacks handled it, on the ship as stored now. A reconciliation
 * that finds an attach a stop left unfinished (`attaching`, its seal) repairs it first, and reconciles a running ship
 * once more after.
 */
export const route = (
  context: Context,
  elsewhere: boolean,
  attaching: typeof TriggerFields.sealed.seal.Type | undefined
) => {
  const visible = context.owned ? context.ship : undefined;
  const running = visible && isRunning(visible) ? visible : undefined;

  return TriggerSchema.match(jobOf(context).trigger, {
    Command: (trigger) => commanded(context, trigger, elsewhere),
    // The deletion is taken up at rest, never routed.
    Deleted: () => finished(context),
    Enqueued: ({ id, kind }) => {
      if (!running) {
        return finished(context);
      }

      const current = { ...context, kinds: { ...context.kinds, [id]: kind } };

      // A notice outlives a reload: its cancellation must still pause the ship that waits on it.
      return Predicate.isObject(kind)
        ? commit(current, noticeQueued(running, id, kind.child))
        : finished(current);
    },
    Idle: ({ seen }) =>
      running && Object.keys(seen).length
        ? commit(context, awaited(running, seen))
        : finished(context),
    Moved: () =>
      running ? commit(context, paused(running, relocated)) : finished(context),
    Reconcile: ({ failed }) => {
      if (attaching !== undefined) {
        return {
          context: {
            ...context,
            due: { reconcile: context.due.reconcile || running !== undefined },
          },
          input: { seal: attaching },
          target: "#ship.live.progress.repairing",
        } as const;
      }

      return running
        ? ({
            context,
            input: { at: context.now, failed, ship: running },
            target: "#ship.live.progress.reconciling",
          } as const)
        : finished(context);
    },
    Rendered: ({ plan, verdict }) => rendered(context, running, plan, verdict),
    Sealed: (trigger) => sealedFor(context, trigger),
    Settled: ({ at, delivered: isDelivered, id }) =>
      settledInbox(context, { at, delivered: isDelivered, id }),
    Terminal: ({ at, reason }) => terminal(context, at, reason),
  });
};
