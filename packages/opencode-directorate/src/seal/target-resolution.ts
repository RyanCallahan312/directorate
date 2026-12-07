import { Effect, Match, Schema } from "effect";

import {
  GitCommands,
  GitHistory,
  GitHub,
  GitListing,
} from "#platform/platform.ts";
import type { PullRequest } from "#platform/platform.ts";
import { CommitPair, Ends, InvalidTarget } from "#seal/resolved-ends.ts";
import { TargetKindSchema } from "#seal/target.ts";
import type { Target } from "#seal/target.ts";

const defaultBranchForAuto = (repo: string) =>
  GitHistory.use((git) => git.defaultBranch(repo)).pipe(
    Effect.mapError(
      (cause) =>
        new InvalidTarget({
          message: `${cause.message} Or use local scope to review only uncommitted changes.`,
        })
    )
  );

const autoEnds = Effect.fnUntraced(function* autoEnds(repo: string) {
  const git = yield* GitHistory;
  const head = yield* git.head(repo);

  const dirty =
    (yield* (yield* GitListing).changedNames(repo, head)).length > 0;

  const commands = yield* GitCommands;
  const hasFirstCommit = yield* commands.hasCommit(repo, head);

  if (!hasFirstCommit) {
    return yield* Effect.fromResult(Ends.beforeFirstCommit(head, dirty));
  }

  const base = yield* defaultBranchForAuto(repo);

  const mergeBase = yield* git.mergeBase(repo, base, head, {
    base,
    head: "HEAD",
  });

  const ahead =
    mergeBase === head
      ? 0
      : Number(
          (yield* commands.run(repo, [
            "rev-list",
            "--count",
            `${mergeBase}..${head}`,
          ])).trim()
        );

  const pair = CommitPair.make({ baseSha: mergeBase, headSha: head });

  return yield* Effect.fromResult(Ends.onBranch(pair, base, ahead, dirty));
});

export const prMergeBase = (repo: string, pr: PullRequest) =>
  GitHistory.use((git) =>
    git.mergeBase(repo, pr.baseRefOid, pr.headRefOid, {
      base: pr.baseRefName,
      head: pr.headRefName,
    })
  );

const acceptsTargetPaths = Schema.is(TargetKindSchema.pick(["local", "paths"]));

const commitEnds = Effect.fnUntraced(function* commitEnds(
  repo: string,
  target: Target
) {
  const git = yield* GitHistory;

  const headSha = yield* git.revParse(
    repo,
    target.commit || target.head || "HEAD"
  );

  const baseSha = yield* git.parentOf(repo, headSha);

  return Ends.commit(CommitPair.make({ baseSha, headSha }), target);
});

const rangeEnds = Effect.fnUntraced(function* rangeEnds(
  repo: string,
  target: Target
) {
  if (!target.base) {
    return yield* new InvalidTarget({
      message:
        "range target needs base (and optional head, default HEAD); base may be @default",
    });
  }

  const git = yield* GitHistory;

  const base =
    target.base === "@default" ? yield* git.defaultBranch(repo) : target.base;

  const head = target.head || "HEAD";
  const headSha = yield* git.revParse(repo, head);
  const baseTip = yield* git.revParse(repo, base);
  const baseSha = yield* git.mergeBase(repo, baseTip, headSha, { base, head });

  return Ends.range(CommitPair.make({ baseSha, headSha }), target, base, head);
});

const prEnds = Effect.fnUntraced(function* prEnds(
  repo: string,
  target: Target
) {
  if (!target.pr) {
    return yield* new InvalidTarget({
      message: "pr target needs pr (number or URL)",
    });
  }

  const pr = yield* (yield* GitHub).pr(repo, target.pr);

  if (!pr.headFetched) {
    return yield* new InvalidTarget({
      message: `Head commit ${pr.headRefOid} of PR #${pr.number} is not in the local repo. Ask the user to run \`git fetch origin pull/${pr.number}/head\`, then seal again.`,
    });
  }

  if (!pr.baseFetched) {
    return yield* new InvalidTarget({
      message: `Base commit ${pr.baseRefOid} of PR #${pr.number} is not in the local repo. Ask the user to run \`git fetch origin ${pr.baseRefName}\`, then seal again.`,
    });
  }

  const baseSha = yield* prMergeBase(repo, pr);

  return Ends.pullRequest(
    CommitPair.make({ baseSha, headSha: pr.headRefOid }),
    target,
    pr
  );
});

const worktreeHead = (repo: string) => GitHistory.use((git) => git.head(repo));

export const resolveEnds = Effect.fn("Directorate.resolveEnds")(
  function* resolveEnds(repo: string, target: Target) {
    if (target.paths?.length && !acceptsTargetPaths(target.kind)) {
      return yield* new InvalidTarget({
        message: `The ${target.kind} target does not support paths. Use local for scoped working-tree changes or paths for whole files.`,
      });
    }

    return yield* Match.value(target.kind).pipe(
      Match.when("auto", () => autoEnds(repo)),
      Match.when("local", () =>
        Effect.map(worktreeHead(repo), (head) => Ends.local(head, target))
      ),
      Match.when("paths", () =>
        Effect.map(worktreeHead(repo), (head) => Ends.paths(head, target))
      ),
      Match.when("commit", () => commitEnds(repo, target)),
      Match.when("range", () => rangeEnds(repo, target)),
      Match.when("pr", () => prEnds(repo, target)),
      Match.exhaustive
    );
  }
);
