import { Layer } from "effect";

import { GitCommands } from "#platform/git-command.ts";
import { GitHistory } from "#platform/git-history.ts";
import { GitListing } from "#platform/git-listing.ts";
import { GitHub } from "#platform/github.ts";

export { UnreadableFile } from "#platform/git-command.ts";

export { GitHistory } from "#platform/git-history.ts";

export { GitHub } from "#platform/github.ts";

export {
  ChangeCodeSchema,
  GitListing,
  isDeletion,
  isRename,
  isRenameOrCopy,
  isTypechange,
} from "#platform/git-listing.ts";

export type { PullRequest } from "#platform/github.ts";

export const gitLayer = Layer.mergeAll(
  GitHistory.layer,
  GitListing.layer,
  GitHub.layer
).pipe(Layer.provideMerge(GitCommands.layer));
