import { Struct, DateTime, Effect, Match } from "effect";

import {
  GitCommands,
  GitHistory,
  GitHub,
  Worktree,
} from "#platform/platform.ts";
import type { PullRequest } from "#platform/platform.ts";
import { RecordDiscovery, Records, sealIdOf } from "#records/records.ts";
import { CommitPair, Ends, InvalidTarget } from "#seal/resolved-ends.ts";
import { isWorktreeImage, Target } from "#seal/target.ts";

const defaultBranchForAuto = (repo: string) =>
  GitHistory.use((git) => git.defaultBranch(repo)).pipe(
    Effect.mapError(
      (cause) =>
        new InvalidTarget({
          message: `${cause.message} Or use local scope to review only uncommitted changes.`,
        })
    )
  );

const autoEnds = Effect.fnUntraced(function* autoEnds(
  repo: string,
  target: Target
) {
  const git = yield* GitHistory;
  const head = yield* git.head(repo);

  const dirty =
    (yield* (yield* Worktree).changes(repo, head, target.files)).names.length >
    0;

  const commands = yield* GitCommands;
  const hasFirstCommit = yield* commands.hasCommit(repo, head);

  if (!hasFirstCommit) {
    return yield* Effect.fromResult(
      Ends.beforeFirstCommit(head, dirty, target)
    );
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

  return yield* Effect.fromResult(
    Ends.onBranch(pair, base, ahead, dirty, target)
  );
});

export const prMergeBase = (repo: string, pr: PullRequest) =>
  GitHistory.use((git) =>
    git.mergeBase(repo, pr.baseRefOid, pr.headRefOid, {
      base: pr.baseRefName,
      head: pr.headRefName,
    })
  );

const commitEnds = Effect.fnUntraced(function* commitEnds(
  repo: string,
  target: Target
) {
  const git = yield* GitHistory;

  const headSha = yield* git.revParse(
    repo,
    [target.commit, target.head].find(
      (value) => value !== undefined && value !== ""
    ) ?? "HEAD"
  );

  const baseSha = yield* git.parentOf(repo, headSha);

  return Ends.commit(CommitPair.make({ baseSha, headSha }), target);
});

export const rangeEnds = Effect.fnUntraced(function* rangeEnds(
  repo: string,
  target: Target
) {
  if (!(target.base !== undefined && target.base !== "")) {
    return yield* new InvalidTarget({
      message: `${target.kind} target needs base (and optional head, default HEAD); base may be @default`,
    });
  }

  const git = yield* GitHistory;

  const base =
    target.base === "@default" ? yield* git.defaultBranch(repo) : target.base;

  const head =
    target.head !== undefined && target.head !== "" ? target.head : "HEAD";

  const headSha = yield* git.revParse(repo, head);
  const baseTip = yield* git.revParse(repo, base);

  const baseSha = target.direct
    ? baseTip
    : yield* git.mergeBase(repo, baseTip, headSha, { base, head });

  return Ends.range(CommitPair.make({ baseSha, headSha }), target, base, head);
});

const prEnds = Effect.fnUntraced(function* prEnds(
  repo: string,
  target: Target
) {
  if (!(target.pr !== undefined && target.pr !== "")) {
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

const sinceEnds = Effect.fnUntraced(function* sinceEnds(
  repo: string,
  target: Target
) {
  const earlier =
    target.since !== undefined && target.since !== ""
      ? yield* (yield* Records).load(yield* sealIdOf(target.since, "lookup"))
      : (yield* (yield* RecordDiscovery).list({ repo }))
          .filter((s) => s.reportedAt !== undefined && !s.planning)
          .toSorted(
            (a, b) =>
              DateTime.toEpochMillis(b.reportedAt ?? b.createdAt) -
              DateTime.toEpochMillis(a.reportedAt ?? a.createdAt)
          )[0];

  if (
    !earlier ||
    earlier.repo !== repo ||
    !earlier.reportedAt ||
    earlier.planning
  ) {
    return yield* new InvalidTarget({
      message: "Select a retained, reported seal from this working tree.",
    });
  }

  const selected = yield* Effect.fromResult(
    Target.make(Struct.assign(target, { since: earlier.id })).within(
      earlier.target
    )
  ).pipe(Effect.mapError((message) => new InvalidTarget({ message })));

  return Ends.make({
    baseSha: earlier.pinsCommit ? earlier.headSha : earlier.baseSha,
    headSha: yield* worktreeHead(repo),
    postImage: selected.postImage,
    target: selected,
    description: `changes since ${earlier.id} → working tree`,
  });
});

export const snapshotEnds = Effect.fnUntraced(function* snapshotEnds(
  repo: string,
  target: Target
) {
  const head =
    target.head !== undefined && target.head !== ""
      ? yield* (yield* GitHistory).revParse(repo, target.head)
      : yield* worktreeHead(repo);

  return Ends.paths(head, target);
});

const incompatibleOptions = (
  target: Target
):
  | "A PR number or URL requires kind pr."
  | "Only commit, range, compare and paths accept head."
  | "Specify one nonempty head or commit."
  | "Use a nonempty reported seal id with kind since."
  | "Use kind commit to review a single commit, or kind paths with head to review whole files at that commit."
  | "Use range or compare to select a base revision."
  | "includeUntracked requires a working-tree destination."
  | undefined => {
  if (
    target.includeUntracked !== undefined &&
    !isWorktreeImage(target.postImage)
  ) {
    return "includeUntracked requires a working-tree destination.";
  }

  if (target.since !== undefined && (!target.fromSeal || !target.since)) {
    return "Use a nonempty reported seal id with kind since.";
  }

  if (target.pr !== undefined && !target.isPullRequest) {
    return "A PR number or URL requires kind pr.";
  }

  if (
    target.commit !== undefined &&
    (!target.isCommit || !target.commit.trim())
  ) {
    return "Use kind commit to review a single commit, or kind paths with head to review whole files at that commit.";
  }

  if (target.base !== undefined && !target.isRange) {
    return "Use range or compare to select a base revision.";
  }

  if (
    target.head !== undefined &&
    !(target.isCommit || target.isRange || target.wholeFiles)
  ) {
    return "Only commit, range, compare and paths accept head.";
  }

  if (
    target.head !== undefined &&
    (!target.head.trim() || target.commit !== undefined)
  ) {
    return "Specify one nonempty head or commit.";
  }

  return undefined;
};

export const resolveEnds = Effect.fn("Directorate.resolveEnds")(
  function* resolveEnds(repo: string, target: Target) {
    const message = incompatibleOptions(target);

    if (message) {
      return yield* new InvalidTarget({ message });
    }

    const ends = yield* Match.value(target.kind).pipe(
      Match.when("auto", () => autoEnds(repo, target)),
      Match.whenOr("local", "staged", "unstaged", () =>
        Effect.map(worktreeHead(repo), (head) => Ends.local(head, target))
      ),
      Match.when("paths", () => snapshotEnds(repo, target)),
      Match.when("commit", () => commitEnds(repo, target)),
      Match.whenOr("range", "compare", () => rangeEnds(repo, target)),
      Match.when("pr", () => prEnds(repo, target)),
      Match.when("since", () => sinceEnds(repo, target)),
      Match.exhaustive
    );

    return ends.described();
  }
);
