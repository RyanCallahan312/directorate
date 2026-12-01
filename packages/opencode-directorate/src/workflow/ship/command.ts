import type { CommandInvocation } from "@opencode/plugin/effect/command";
import { Cause, Effect, Match, Schema } from "effect";

import { agentNamed } from "../../feature/agents/agent.ts";
import { startsWithRecheck } from "../review/request.ts";
import { isPaused, queued } from "./state.ts";
import type { ShipState } from "./state.ts";

export const causeMessage = (cause: Cause.Cause<unknown>) =>
  Cause.prettyErrors(cause)[0]?.message ?? Cause.pretty(cause);

export const restartAttached =
  "Start a new /directorate-ship with the request and attachments; their delivery could not be confirmed.";

export const cancelFirst = (id: string) =>
  `Cancel the exact queued ship input ${id} in OpenCode or let it be delivered. If OpenCode confirms it is no longer queued and Ship missed the event, run /directorate-ship forget ${id}. Forget only discards automation; it does not cancel input.`;

export const hasAttachments = ({
  files,
  agents,
  skills,
}: CommandInvocation["prompt"]) =>
  Boolean(files?.length || agents?.length || skills?.length);

export const describe = (state: ShipState) => {
  const pending = queued(state);

  return [
    `Directorate ship ${state.status}${pending ? " (queued input can still execute)" : ""}.`,
    `Request: ${state.request.trim() || "(configured defaults)"}`,
    `Rounds this run: ${state.rounds}`,
    `Seals: ${state.chain.join(" → ") || "none"}`,
    `Reason: ${state.reason}`,
    state.lastHostFailure &&
      `Latest host outcome before delivery (not attributed to this ship): ${state.lastHostFailure}`,
    pending && cancelFirst(pending),
    !pending &&
      isPaused(state) &&
      (state.needsAttachments
        ? restartAttached
        : (state.recovery ??
          "Resolve the blocker, then use /directorate-ship resume, or use /directorate-ship stop to clear it.")),
  ]
    .filter(Boolean)
    .join("\n");
};

export class ShipElsewhere extends Schema.TaggedError<
  ShipElsewhere,
  { readonly brand: unique symbol }
>()("ShipElsewhere", { message: Schema.String }) {}

export class ShipCommandRefused extends Schema.TaggedError<
  ShipCommandRefused,
  { readonly brand: unique symbol }
>()("ShipCommandRefused", { message: Schema.String }) {}

export class ShipStatus extends Schema.TaggedError<
  ShipStatus,
  { readonly brand: unique symbol }
>()("ShipStatus", { message: Schema.String }) {}

export const RefusalSchema = Schema.Union([
  ShipStatus,
  ShipElsewhere,
  ShipCommandRefused,
]);

const FORGET = /^forget(?:\s|$)/u;

const FORGET_ID = /^forget\s+(?<id>\S+)$/iu;

class StatusCommand extends Schema.TaggedClass<
  StatusCommand,
  { readonly brand: unique symbol }
>()("Status", {}) {}

class PauseCommand extends Schema.TaggedClass<
  PauseCommand,
  { readonly brand: unique symbol }
>()("Pause", {}) {}

class ResumeCommand extends Schema.TaggedClass<
  ResumeCommand,
  { readonly brand: unique symbol }
>()("Resume", {}) {}

class StopCommand extends Schema.TaggedClass<
  StopCommand,
  { readonly brand: unique symbol }
>()("Stop", {}) {}

class ForgetCommand extends Schema.TaggedClass<
  ForgetCommand,
  { readonly brand: unique symbol }
>()("Forget", { id: Schema.optionalKey(Schema.String) }) {}

class RecheckCommand extends Schema.TaggedClass<
  RecheckCommand,
  { readonly brand: unique symbol }
>()("Recheck", {}) {}

class StartCommand extends Schema.TaggedClass<
  StartCommand,
  { readonly brand: unique symbol }
>()("Start", { request: Schema.String }) {}

export const ShipCommandSchema = Schema.Union([
  StatusCommand,
  PauseCommand,
  ResumeCommand,
  StopCommand,
  ForgetCommand,
  RecheckCommand,
  StartCommand,
]).pipe(Schema.toTaggedUnion("_tag"));

export type ShipCommand = typeof ShipCommandSchema.Type;

const forgetCommand = (raw: string) => {
  const id = FORGET_ID.exec(raw.trim())?.groups?.id;

  return ForgetCommand.make(id === undefined ? {} : { id });
};

export const parseShipCommand = (raw: string) =>
  Match.value(raw.trim().toLowerCase()).pipe(
    Match.when("status", () => StatusCommand.make({})),
    Match.when("pause", () => PauseCommand.make({})),
    Match.when("resume", () => ResumeCommand.make({})),
    Match.when("stop", () => StopCommand.make({})),
    Match.when(
      (action) => FORGET.test(action),
      () => forgetCommand(raw)
    ),
    Match.orElse(() =>
      startsWithRecheck(raw)
        ? RecheckCommand.make({})
        : StartCommand.make({ request: raw })
    )
  );

export const refusesAttachments = ShipCommandSchema.isAnyOf([
  "Pause",
  "Status",
  "Stop",
  "Forget",
]);

export const isStatus = ShipCommandSchema.isAnyOf(["Status"]);

export const isPause = ShipCommandSchema.isAnyOf(["Pause"]);

export const isResume = ShipCommandSchema.isAnyOf(["Resume"]);

export const isRecheck = ShipCommandSchema.isAnyOf(["Recheck"]);

export const isStart = ShipCommandSchema.isAnyOf(["Start"]);

export const isForget = ShipCommandSchema.isAnyOf(["Forget"]);

export const clears = ShipCommandSchema.isAnyOf(["Stop", "Forget"]);

export const fromAgent =
  "Use /directorate-ship from the calling session, not from a Directorate agent.";

export const assertAgent = (agent: string | undefined) =>
  agentNamed(agent)
    ? Effect.fail(new ShipElsewhere({ message: fromAgent }))
    : Effect.void;
