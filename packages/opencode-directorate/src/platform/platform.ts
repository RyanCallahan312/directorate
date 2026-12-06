import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Effect, FileSystem, Layer, Option } from "effect";
import type { Context } from "effect";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { nodeProcessIdentity } from "#platform/process-identity.ts";

export {
  bindingClaim,
  ChangeBulletin,
  ClaimHolder,
  reviewClaim,
  SessionHints,
  writerCapabilities,
  WriterClaims,
} from "#platform/claims.ts";

export type { ClaimKey } from "#platform/claims.ts";

export { runChildCommand } from "#platform/command.ts";

export {
  ChangeCodeSchema,
  GitCommands,
  GitHistory,
  GitHub,
  gitLayer,
  GitListing,
  isDeletion,
  isRename,
  isRenameOrCopy,
  isTypechange,
  UnreadableFile,
} from "#platform/git.ts";

export type { PullRequest } from "#platform/git.ts";

export {
  IO_CONCURRENCY,
  isDeletedSignature,
  isDirectory,
  isFile,
  Worktree,
} from "#platform/git/worktree.ts";

export type { LiveEntry } from "#platform/git/worktree.ts";

export { sha256 } from "#platform/hash.ts";

export {
  ActivationAdmission,
  adaptHostCall,
  Host,
  hostCallFailed,
  submitHostPrompt,
} from "#platform/host.ts";

export {
  actorFromToolContext,
  bindHostAdapter,
  isSubagentTool,
  optional,
  positiveInt,
  str,
  strArr,
  ToolCatalog,
} from "#platform/host/adapter.ts";

export type { DefineTool } from "#platform/host/adapter.ts";

export {
  beforeHookDeadline,
  HOOK_DEADLINE,
  HookDeadlinePassed,
  pastHookDeadline,
} from "#platform/host/hook-deadline.ts";

export {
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
} from "#platform/host/records.ts";

export type { HostSessionActivity } from "#platform/host/records.ts";

export { processLock } from "#platform/permits.ts";

export {
  AskTimedOut,
  ClaimContested,
  KeyedActorFamily,
  Mailroom,
  MailroomClosed,
  MailroomTelemetry,
  NotAdmitted,
  WriterStopped,
} from "#platform/mailroom.ts";

export type { MailroomError } from "#platform/mailroom.ts";

export type { FamilySpec } from "#platform/mailroom/keyed-actor-family.ts";

export { RequestIdSchema } from "#platform/mailroom/reply-channel.ts";

export type { Channel, RequestId } from "#platform/mailroom/reply-channel.ts";

export { ProcessIdentity } from "#platform/process-identity.ts";

export {
  Leased,
  Refused,
  ServerElsewhere,
  Station,
  StationDuties,
  stationDuties,
} from "#platform/station.ts";

export type { HostEvent } from "#platform/station.ts";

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
