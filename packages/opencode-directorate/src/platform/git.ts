import { Context, Effect, Layer } from "effect";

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

const make = Effect.gen(function* make() {
  const { blob, hasCommit, indexMode, isIgnored, root, rootOption, run } =
    yield* GitCommands;

  const history = yield* GitHistory;
  const listing = yield* GitListing;
  const github = yield* GitHub;

  return {
    blob,
    hasCommit,
    indexMode,
    isIgnored,
    root,
    rootOption,
    run,
    ...history,
    ...listing,
    ...github,
  };
});

export class Git extends Context.Service<Git, Effect.Success<typeof make>>()(
  "directorate/Git"
) {
  static readonly layer = Layer.effect(Git, make).pipe(
    Layer.provideMerge(
      Layer.mergeAll(GitHistory.layer, GitListing.layer, GitHub.layer).pipe(
        Layer.provideMerge(GitCommands.layer)
      )
    )
  );
}
