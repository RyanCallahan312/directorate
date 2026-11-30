import { Layer } from "effect";

import { GitCommands } from "./git-command.ts";
import { GitHistory } from "./git-history.ts";
import { GitListing } from "./git-listing.ts";
import { GitHub } from "./github.ts";

export { UnreadableFile } from "./git-command.ts";

export { GitHistory } from "./git-history.ts";

export { GitHub } from "./github.ts";

export {
  ChangeCodeSchema,
  GitListing,
  isDeletion,
  isRename,
  isRenameOrCopy,
  isTypechange,
} from "./git-listing.ts";

export type { PullRequest } from "./github.ts";

export const gitLayer = Layer.mergeAll(
  GitHistory.layer,
  GitListing.layer,
  GitHub.layer
).pipe(Layer.provideMerge(GitCommands.layer));
