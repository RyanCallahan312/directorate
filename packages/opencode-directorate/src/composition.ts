import { Layer } from "effect";

import { SettingsStore } from "./feature/settings/settings.ts";
import {
  gitLayer,
  Mailroom,
  nodeLayer,
  ToolCatalog,
  Worktree,
  writerCapabilities,
} from "./platform/platform.ts";
import { Records, StateRoot } from "./records/records.ts";

export const platformLayer = Layer.mergeAll(
  Records.layer,
  Worktree.layer,
  SettingsStore.layer,
  ToolCatalog.layer,
  Mailroom.layer.pipe(Layer.provideMerge(writerCapabilities))
).pipe(
  Layer.provideMerge(Layer.merge(gitLayer, StateRoot.layer)),
  Layer.provideMerge(nodeLayer)
);

export type Platform = Layer.Success<typeof platformLayer>;
