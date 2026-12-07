import { Layer } from "effect";

import {
  gitLayer,
  Mailroom,
  nodeLayer,
  ToolCatalog,
  Worktree,
  writerCapabilities,
} from "#platform/platform.ts";
import type {
  ChangeBulletin,
  GitCommands,
  GitHistory,
  GitHub,
  GitListing,
  SessionHints,
  WriterClaims,
} from "#platform/platform.ts";
import { Records, StateRoot } from "#records/records.ts";
import { SettingsStore } from "#settings/settings.ts";

type RequiredPlatformServices =
  | ChangeBulletin
  | GitCommands
  | GitHistory
  | GitHub
  | GitListing
  | Mailroom
  | Records
  | SessionHints
  | SettingsStore
  | StateRoot
  | ToolCatalog
  | Worktree
  | WriterClaims;

export const platformLayer = Layer.mergeAll(
  Records.layer,
  Worktree.layer,
  SettingsStore.layer,
  ToolCatalog.layer,
  Mailroom.layer.pipe(Layer.provideMerge(writerCapabilities))
).pipe(
  Layer.provideMerge(Layer.merge(gitLayer, StateRoot.layer)),
  Layer.provideMerge(nodeLayer)
) satisfies Layer.Layer<RequiredPlatformServices, unknown, never>;

export type Platform = Layer.Success<typeof platformLayer>;
