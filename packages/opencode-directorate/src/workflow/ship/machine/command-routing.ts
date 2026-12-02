import {
  cancelFirst,
  clears,
  describe,
  fromAgent,
  isForget,
  isPause,
  isRecheck as requestsExistingSealRecheck,
  isResume,
  isStart,
  isStatus,
  restartAttached,
  ShipCommandRefused,
  ShipElsewhere,
  ShipStatus,
} from "../command.ts";
import type { ShipCommand } from "../command.ts";
import { AdvanceMode, StartMode } from "../decision.ts";
import type { CommandTrigger } from "../job.ts";
import type { Context, LoadedShip } from "../protocol.ts";
import { CommandReadingSchema, HeldWorkSchema } from "../protocol.ts";
import type { ShipState } from "../state.ts";
import { isActive, isPaused, paused, queued, resumed } from "../state.ts";
import {
  callerCancelled,
  commit as requestShipCommit,
  finished,
  jobOf,
  refused,
  continueJob,
} from "./job-routing.ts";
import { advance } from "./recovery-routing.ts";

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

  return continueJob({ ...context, kinds: {} }, { intent: "DropShip" });
};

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

export const act = (
  context: Context,
  command: ShipCommand,
  attachments: boolean
) => {
  const job = { ...jobOf(context), inquired: true };
  const { work } = context;

  const checked = HeldWorkSchema.isAnyOf(["CheckedCommand"])(work)
    ? work
    : undefined;

  const current = {
    ...context,
    work: checked
      ? HeldWorkSchema.cases.CheckedCommand.make({
          fromAgent: checked.fromAgent,
          job,
        })
      : HeldWorkSchema.cases.Held.make({ job }),
  };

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
      ? requestShipCommit(current, paused(state, "Paused by the user."))
      : refuse("No active Directorate ship to pause.");
  }

  if (state && isActive(state)) {
    return refuse("A Directorate ship is already active in this session.");
  }

  if (checked?.fromAgent) {
    return refused(current, ShipElsewhere.make({ message: fromAgent }));
  }

  if (isResume(command)) {
    return resuming(current, state);
  }

  if (requestsExistingSealRecheck(command)) {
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

export const commanded = (
  context: Context,
  trigger: CommandTrigger,
  loaded: LoadedShip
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

  if (loaded.session?.elsewhere) {
    return CommandReadingSchema.cases.Refuse.make({
      refusal: ShipElsewhere.make({
        message:
          "Run this command from the session's current OpenCode location.",
      }),
    });
  }

  const id =
    !isForget(command) && ship && ship.location === context.run.location
      ? queued(ship)
      : undefined;

  return id && ship
    ? CommandReadingSchema.cases.Inquire.make({ at: loaded.now, id, ship })
    : CommandReadingSchema.cases.Act.make({ attachments, command });
};
