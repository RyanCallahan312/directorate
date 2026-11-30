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
  ClaimFamilySchema,
  ClaimGranted,
  ClaimHolder,
  claimKey,
  ClaimKeySchema,
  ClaimResultSchema,
  Fenced,
  HeldBy,
  isClaimGranted,
  reviewClaim,
  SessionHints,
  shipClaim,
  writerCapabilities,
  WriterCarryover,
  WriterClaims,
} from "./claims.ts";

export type {
  ClaimFamily,
  ClaimKey,
  ClaimResult,
  YieldThunk,
} from "./claims.ts";

export { command, runChildCommand } from "./command.ts";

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
  activity,
  createdAt,
  HostActivitySchema,
  hostIdleMessages,
  hostLocationKey,
  HostLocationKeySchema,
  hostMessageCreatedAt,
  hostSessionIdleAt,
  idleAt,
  isHostOutcomeFailed,
  isHostOutcomeInterrupted,
  isHostOutcomeSucceeded,
  isHostSessionIdle,
  isHostSessionOrphaned,
  isHostSessionRunning,
  isIdle,
  isInterrupted,
  isOrphaned,
  isShutdown,
  isSucceeded,
  isSynthetic,
  isUserInput,
  isUserStop,
  locationKey,
  readHostSessionActivity,
  turns,
} from "./host-record.ts";

export type {
  Activity,
  HostLocationKey,
  HostSessionActivity,
} from "./host-record.ts";

export {
  asHook,
  beforeHookDeadline,
  HOOK_DEADLINE,
  HookDeadlinePassed,
  pastHookDeadline,
} from "./hook-deadline.ts";

export { keyedLock, processLock } from "./keyed-lock.ts";

export {
  AskTimedOut,
  ClaimContested,
  CLOSE_DEADLINE,
  KeyedActorFamily,
  Mailroom,
  MailroomClosed,
  NotAdmitted,
  TOOL_DEADLINE,
  WriterStopped,
} from "./mailroom.ts";

export type { MailroomError } from "./mailroom.ts";

export { oweEvent } from "./owed-events.ts";

export { RequestIdSchema } from "./reply-channel.ts";

export type { Channel, RequestId } from "./reply-channel.ts";

export { ProcessIdentity } from "./process-identity.ts";

export {
  LeaseUnavailable,
  Leased,
  Refused,
  isShipShare,
  ServerElsewhere,
  Station,
  StationDuties,
  stationDuties,
  TappedAt,
} from "./station.ts";

export type { HostEvent } from "./station.ts";

export {
  ActivationAdmission,
  actor,
  actorFromToolContext,
  adapter,
  Gate,
  isSubagentTool,
  bindHostAdapter,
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
