import { Layer } from "effect";

import {
  gitLayer,
  Mailroom,
  nodeLayer,
  ToolCatalog,
  Worktree,
  writerCapabilities,
  writerCapabilitiesWith,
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
import { Records, StateRoot, writerPermit } from "#records/records.ts";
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

const platformWith = <R>(
  claims: Layer.Layer<WriterClaims | SessionHints | ChangeBulletin, never, R>
) =>
  Layer.mergeAll(
    Records.services,
    Worktree.layer,
    SettingsStore.layer,
    ToolCatalog.layer,
    Mailroom.services.pipe(Layer.provideMerge(claims))
  ).pipe(
    Layer.provideMerge(Layer.merge(gitLayer, StateRoot.layer)),
    Layer.provideMerge(nodeLayer)
  );

export const platformLayer = platformWith(
  writerCapabilities
) satisfies Layer.Layer<RequiredPlatformServices, unknown>;

export const pluginPlatform = platformWith(
  writerCapabilitiesWith(writerPermit)
);

export type Platform = Layer.Success<typeof platformLayer>;
