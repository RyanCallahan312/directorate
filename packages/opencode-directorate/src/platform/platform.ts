import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Effect, FileSystem, Layer, Option } from "effect";
import type { Context } from "effect";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { nodeProcessIdentity } from "./process-identity.ts";

export {
  bindingClaim,
  ChangeBulletin,
  ClaimHolder,
  reviewClaim,
  SessionHints,
  writerCapabilities,
  WriterClaims,
} from "./claims.ts";

export type { ClaimKey } from "./claims.ts";

export { runChildCommand } from "./command.ts";

export { GitCommands } from "./git-command.ts";

export {
  ChangeCodeSchema,
  gitLayer,
  GitHistory,
  GitHub,
  GitListing,
  isDeletion,
  isRename,
  isRenameOrCopy,
  isTypechange,
  UnreadableFile,
} from "./git.ts";

export type { PullRequest } from "./git.ts";

export { sha256 } from "./hash.ts";

export { Host } from "./host.ts";

export {
  HostActivitySchema,
  hostIdleMessages,
  hostLocationKey,
  hostMessageCreatedAt,
  hostSessionIdleAt,
  isHostOutcomeFailed,
  isHostOutcomeInterrupted,
  isHostOutcomeSucceeded,
  isHostSessionIdle,
  isHostSessionOrphaned,
  isHostSessionRunning,
  isShutdown,
  isSynthetic,
  isUserInput,
  isUserStop,
  readHostSessionActivity,
} from "./host-record.ts";

export type { HostSessionActivity } from "./host-record.ts";

export {
  asHook,
  beforeHookDeadline,
  HOOK_DEADLINE,
  HookDeadlinePassed,
  pastHookDeadline,
} from "./hook-deadline.ts";

export { processLock } from "./keyed-lock.ts";

export {
  AskTimedOut,
  ClaimContested,
  KeyedActorFamily,
  Mailroom,
  MailroomClosed,
  MailroomTelemetry,
  NotAdmitted,
  WriterStopped,
} from "./mailroom.ts";

export type { MailroomError } from "./mailroom.ts";

export type { FamilySpec } from "./mailroom/keyed-actor-family.ts";

export { LaunchHint } from "./session-hints.ts";

export { RequestIdSchema } from "./reply-channel.ts";

export type { Channel, RequestId } from "./reply-channel.ts";

export { ProcessIdentity } from "./process-identity.ts";

export {
  Leased,
  Refused,
  ServerElsewhere,
  Station,
  StationDuties,
  stationDuties,
} from "./station.ts";

export type { HostEvent } from "./station.ts";

export {
  ActivationAdmission,
  actorFromToolContext,
  bindHostAdapter,
  isSubagentTool,
  optional,
  positiveInt,
  str,
  strArr,
  ToolCatalog,
} from "./tool.ts";

export type { DefineTool } from "./tool.ts";

export {
  IO_CONCURRENCY,
  isDeletedSignature,
  isDirectory,
  isFile,
  Worktree,
} from "./worktree.ts";

export type { LiveEntry } from "./worktree.ts";

const ambientOr = <I, S, E, R>(
  service: Context.Key<I, S>,
  fallback: Layer.Layer<I, E, R>
) =>
  Layer.unwrap(
    Effect.serviceOption(service).pipe(
      Effect.map(
        Option.match({
          onNone: () => fallback,
          onSome: (found) => Layer.succeed(service, found),
        })
      )
    )
  );

const processLayer = ambientOr(
  ChildProcessSpawner,
  NodeChildProcessSpawner.layer
);

const fileSystemLayer = ambientOr(FileSystem.FileSystem, NodeFileSystem.layer);

export const nodeLayer = Layer.mergeAll(
  processLayer,
  NodeCrypto.layer,
  nodeProcessIdentity
).pipe(Layer.provideMerge(Layer.merge(fileSystemLayer, NodePath.layer)));
