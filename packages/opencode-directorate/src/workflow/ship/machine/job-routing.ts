import { Option } from "effect";

import type { RequestId } from "../../../platform/platform.ts";
import type { RefusalSchema } from "../logic.ts";
import {
  isDeletedTrigger,
  JobSchema,
  ReconcileTrigger,
  TriggerSchema,
} from "../logic.ts";
import type { Committed, Context, RunSchema } from "../protocol.ts";
import { isActive, isPaused, isRunning, isWaiting, queued } from "../state.ts";
import type { ShipState } from "../state.ts";

// ---------- where a job goes next ----------
/** The job the machine runs now; an internal one stands in when none was recorded. */
export const jobOf = (context: Context) =>
  context.job ??
  JobSchema.make({
    inquired: false,
    kind: "internal",
    label: `ship ${context.sessionID}`,
    trigger: ReconcileTrigger.make({}),
  });

/** Adopts a write if it is newer than the one adopted last. */
export const adopt = (context: Context, write: Committed | undefined) =>
  write && write.version > context.version
    ? {
        ...context,
        owned: write.owned,
        ship: write.ship,
        version: write.version,
      }
    : context;

/** The resting state the stored ship maps to. */
export const restingFor = (ship: ShipState | undefined) => {
  if (!ship) {
    return "resting.absent" as const;
  }

  if (isWaiting(ship)) {
    return "resting.driving.waiting" as const;
  }

  if (isActive(ship)) {
    if (!ship.inbox && ship.wokeAt !== undefined) {
      return "resting.driving.active.wokenByNotice" as const;
    }

    return !ship.inbox && Object.keys(ship.awaiting ?? {}).length
      ? ("resting.driving.active.parkedForChildren" as const)
      : ("resting.driving.active.executing" as const);
  }

  if (isPaused(ship)) {
    return queued(ship)
      ? ("resting.paused.pending" as const)
      : ("resting.paused.clear" as const);
  }

  return "resting.complete" as const;
};

/**
 * Whether a restored ship reconciles as soon as it rests: a running ship of this location a prior boot drove, whose
 * callbacks this boot never heard, is reconciled from the host's record at once (never resent). One whose admission the
 * prior boot left uncertain waits for the watch instead: confirming it is final (an input the history does not show
 * pauses the ship, and Ship never resends it), so the host gets the watch's interval to deliver an input it may still
 * hold queued after the restart.
 */
export const restoresDue = (
  owned: boolean,
  run: typeof RunSchema.Type,
  ship: ShipState | undefined
) =>
  owned &&
  ship !== undefined &&
  isRunning(ship) &&
  ship.boot !== run.boot &&
  !ship.admitting;

/** Whether the session's deletion waits in the inbox: it goes before anything else. */
export const deleting = (context: Context) =>
  context.inbox.some((job) => isDeletedTrigger(job.trigger));

/**
 * A job still reading the host's or the review's record gives way to the session's deletion at once: it writes nothing
 * it would have to finish, and its caller hears that the ship is gone.
 */
export const giveWay = (context: Context) =>
  deleting(context) ? ({ context, target: "abandoning" } as const) : undefined;

/** Back to rest: the job's effect already answered it. */
export const restored = (context: Context) =>
  ({ context: { ...context, job: undefined }, target: "restore" }) as const;

/** The job ends without a write: its caller hears success. */
export const finished = (context: Context) =>
  ({ context, target: "answering" }) as const;

/** The command is refused: its caller hears why. */
export const refused = (context: Context, refusal: typeof RefusalSchema.Type) =>
  ({ context, input: { refusal }, target: "refusing" }) as const;

/** Stores `write`; a manual command then answers with `status` instead of success. A pending deletion wins instead. */
export const commit = (context: Context, write: ShipState, status?: string) =>
  deleting(context)
    ? ({ context, target: "abandoning" } as const)
    : ({ context, input: { status, write }, target: "committing" } as const);

/** Stores `write`, if the job decided one; else the job ends. */
export const settleWith = (context: Context, write: ShipState | undefined) =>
  write ? commit(context, write) : finished(context);

/** Rests after an effect that answered its job, adopting what it wrote. */
export const rested = (context: Context, write: Option.Option<Committed>) =>
  restored(adopt(context, Option.getOrUndefined(write)));

/**
 * Whether the caller of the command in hand cancelled it: it still stops safely before it writes its intent. Only a
 * command stops for its caller: a host event or hook carries what happened, which a ship must take in even when its
 * sender stopped waiting for the answer.
 */
export const callerCancelled = (context: Context) => {
  const { requestId, trigger } = jobOf(context);

  return (
    TriggerSchema.isAnyOf(["Command"])(trigger) &&
    requestId !== undefined &&
    context.cancelled === requestId
  );
};

/** A command whose inquiry into its queued input is still running: its commits do not answer it. */
export const inquiring = (context: Context) => {
  const job = jobOf(context);

  return TriggerSchema.isAnyOf(["Command"])(job.trigger) && !job.inquired;
};

/**
 * Admits a job in any state: it records its request for the Mailroom and joins the inbox, which `resting` takes up in
 * order, so the job runs as soon as the ship rests, or at once if it does.
 */
export const queue = (
  context: Context,
  requestId: RequestId,
  kind: typeof JobSchema.Type.kind,
  label: string,
  trigger: typeof TriggerSchema.Type
) => ({
  context: {
    ...context,
    accepted: requestId,
    inbox: [
      ...context.inbox,
      JobSchema.make({ inquired: false, kind, label, requestId, trigger }),
    ],
  },
});

/** An effect died outside its own handling: the job's caller hears a defect, and the ship rests. */
export const aborted = (context: Context) =>
  ({ context: { ...context, sending: false }, target: "aborting" }) as const;
