import {
  cancelFirst,
  clears,
  describe,
  fromAgent,
  isForget,
  isPause,
  isRecheck,
  isResume,
  isStart,
  isStatus,
  restartAttached,
  ShipCommandRefused,
  ShipElsewhere,
  ShipStatus,
} from "../command.ts";
import type { ShipCommand } from "../command.ts";
import type { CommandTrigger } from "../logic.ts";
import { AdvanceMode, StartMode } from "../logic.ts";
import type { Context } from "../protocol.ts";
import { CommandReadingSchema } from "../protocol.ts";
import type { ShipState } from "../state.ts";
import { isActive, isPaused, paused, queued, resumed } from "../state.ts";
import {
  callerCancelled,
  commit,
  finished,
  jobOf,
  refused,
} from "./job-routing.ts";
import { advance } from "./recovery-routing.ts";

/** Stop or forget: the ship's record is dropped, unless an input it names may still be queued. */
const cleared = (
  context: Context,
  command: ShipCommand,
  pending: string | undefined
) => {
  if (isForget(command) ? !pending || command.id !== pending : pending) {
    return refused(
      context,
      ShipCommandRefused.make({
        message: pending
          ? cancelFirst(pending)
          : "No undelivered ship input to forget.",
      })
    );
  }

  return {
    context: { ...context, kinds: {} },
    target: "#ship.live.progress.dropping",
  } as const;
};

/** Resume: a paused ship of this location, whose attachments were delivered, decides its next step anew. */
const resuming = (context: Context, state: ShipState | undefined) => {
  if (!state || !isPaused(state)) {
    return refused(
      context,
      ShipCommandRefused.make({
        message: "No paused Directorate ship to resume.",
      })
    );
  }

  if (state.location !== context.run.location) {
    return refused(
      context,
      ShipElsewhere.make({
        message:
          "This ship belongs to its original OpenCode location. Start a new ship here instead.",
      })
    );
  }

  return state.needsAttachments
    ? refused(context, ShipCommandRefused.make({ message: restartAttached }))
    : advance(
        context,
        AdvanceMode.make({
          from: resumed(state, context.run),
          manual: true,
          pausesOnDefect: false,
        })
      );
};

/**
 * A command acting on the ship as stored, once any queued input it still named has been checked. A command whose caller
 * cancelled stops here, at the latch, before its own write, removal, or submission; what its inquiry found the host
 * did is already stored.
 */
export const act = (
  context: Context,
  command: ShipCommand,
  attachments: boolean
) => {
  const current = { ...context, job: { ...jobOf(context), inquired: true } };
  const { ship: state } = context;
  const pending = state && queued(state);

  if (callerCancelled(context)) {
    return finished(current);
  }

  const refuse = (message: string) =>
    refused(current, ShipCommandRefused.make({ message }));

  if (clears(command)) {
    return cleared(current, command, pending);
  }

  if (pending) {
    return refuse(cancelFirst(pending));
  }

  if (isPause(command)) {
    return state && isActive(state)
      ? commit(current, paused(state, "Paused by the user."))
      : refuse("No active Directorate ship to pause.");
  }

  if (state && isActive(state)) {
    return refuse("A Directorate ship is already active in this session.");
  }

  if (context.fromAgent) {
    return refused(current, ShipElsewhere.make({ message: fromAgent }));
  }

  if (isResume(command)) {
    return resuming(current, state);
  }

  if (isRecheck(command)) {
    return refuse(
      "/directorate-ship starts a new review. Use /directorate-review --recheck to re-check an existing seal."
    );
  }

  return isStart(command)
    ? advance(
        current,
        StartMode.make({ attachments, request: command.request })
      )
    : finished(current);
};

/** A command's first look at the ship: refusals that need nothing more, then its inquiry into a queued input. */
export const commanded = (
  context: Context,
  trigger: CommandTrigger,
  elsewhere: boolean
) => {
  const { attachments, command } = trigger;
  const { ship } = context;

  if (isStatus(command)) {
    return CommandReadingSchema.cases.Refuse.make({
      refusal: ShipStatus.make({
        message: ship ? describe(ship) : "No Directorate ship in this session.",
      }),
    });
  }

  if (elsewhere) {
    return CommandReadingSchema.cases.Refuse.make({
      refusal: ShipElsewhere.make({
        message:
          "Run this command from the session's current OpenCode location.",
      }),
    });
  }

  // Forget discards exactly the input the user names, as Ship last recorded it.
  const id =
    !isForget(command) && ship && ship.location === context.run.location
      ? queued(ship)
      : undefined;

  return id && ship
    ? CommandReadingSchema.cases.Inquire.make({ at: context.now, id, ship })
    : CommandReadingSchema.cases.Act.make({ attachments, command });
};
