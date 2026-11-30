import { Result, Schema } from "effect";

import { scopeOf } from "../exclusions.ts";
import { sha256, Worktree } from "../platform/platform.ts";
import type { PullRequest } from "../platform/platform.ts";
import { isCommitImage, PostImageSchema, Target } from "./target.ts";

export class InvalidTarget extends Schema.TaggedError<
  InvalidTarget,
  { readonly brand: unique symbol }
>()("InvalidTarget", { message: Schema.String }) {}

export const endsPair = (base: string, head?: string) =>
  `${base.slice(0, 10)} → ${head === undefined ? "working tree" : head.slice(0, 10)}`;

const CommitPairSchema = Schema.Struct({
  baseSha: Schema.String,
  headSha: Schema.String,
});

export class CommitPair extends Schema.Class<
  CommitPair,
  { readonly brand: unique symbol }
>("directorate/CommitPair")(CommitPairSchema) {
  get label() {
    return endsPair(this.baseSha, this.headSha);
  }

  repinning(description: string) {
    return description.replace(
      /\((?<prefix>[^()]*?)[0-9a-f]{10} → [0-9a-f]{10}\)/u,
      `($<prefix>${this.label})`
    );
  }

  fingerprint() {
    return sha256(`commit:${this.baseSha}:${this.headSha}`);
  }
}

export const repinDescription = (
  description: string,
  base: string,
  head: string
) => CommitPair.make({ baseSha: base, headSha: head }).repinning(description);

export class Comparison extends Schema.Class<
  Comparison,
  { readonly brand: unique symbol }
>("directorate/Comparison")({
  ...CommitPairSchema.fields,
  postImage: PostImageSchema,
  scope: Schema.optional(Schema.Array(Schema.String)),
}) {
  fingerprint(repo: string) {
    return isCommitImage(this.postImage)
      ? CommitPair.make(this).fingerprint()
      : Worktree.use((wt) => wt.fingerprint(repo, this.baseSha, this.scope));
  }
}

export const endsFingerprint = (
  repo: string,
  ends: typeof Comparison.Encoded
) => Comparison.make(ends).fingerprint(repo);

export class Ends extends Schema.Class<Ends, { readonly brand: unique symbol }>(
  "directorate/Ends"
)({
  baseSha: Comparison.fields.baseSha,
  baseTip: Schema.optional(Schema.String),
  description: Schema.String,
  headSha: Comparison.fields.headSha,
  postImage: Comparison.fields.postImage,
  scope: Comparison.fields.scope,
  target: Target,
}) {
  static local(head: string, target: Target) {
    return Ends.make({
      baseSha: head,
      description: `local changes (staged, unstaged, untracked) vs HEAD ${head.slice(0, 10)}`,
      headSha: head,
      postImage: "worktree",
      scope: scopeOf(target.paths),
      target,
    });
  }

  static beforeFirstCommit(head: string, dirty: boolean) {
    return dirty
      ? Result.succeed(Ends.local(head, Target.make({ kind: "local" })))
      : Result.fail(
          new InvalidTarget({
            message:
              "No local changes, and HEAD has no commits yet. Ask the user what to review.",
          })
        );
  }

  static onBranch(
    pair: CommitPair,
    defaultBranch: string,
    ahead: number,
    dirty: boolean
  ) {
    if (!dirty && !ahead) {
      return Result.fail(
        new InvalidTarget({
          message: `No local changes, and HEAD has no commits beyond ${defaultBranch}. Ask the user what to review.`,
        })
      );
    }

    const target = Target.make({ kind: "local" });

    return Result.succeed(
      ahead
        ? Ends.make({
            baseSha: pair.baseSha,
            description: `branch ${ahead} commit${ahead === 1 ? "" : "s"} ahead of ${defaultBranch}${dirty ? " plus local changes" : ""} (merge-base ${endsPair(pair.baseSha)})`,
            headSha: pair.headSha,
            postImage: "worktree",
            target,
          })
        : Ends.local(pair.headSha, target)
    );
  }

  static paths(head: string, target: Target) {
    const scope = scopeOf(target.paths);

    return Ends.make({
      baseSha: head,
      description: `files under ${(scope ?? ["the whole repository"]).join(", ")} at HEAD ${head.slice(0, 10)} plus working-tree edits`,
      headSha: head,
      postImage: "worktree",
      scope,
      target,
    });
  }

  static commit(pair: CommitPair, target: Target) {
    return Ends.make({
      baseSha: pair.baseSha,
      description: `commit ${pair.headSha.slice(0, 10)}`,
      headSha: pair.headSha,
      postImage: "commit",
      target: Target.make({ ...target, commit: pair.headSha }),
    });
  }

  static range(pair: CommitPair, target: Target, base: string, head: string) {
    return Ends.make({
      baseSha: pair.baseSha,
      description: `${base}...${head} (merge-base ${pair.label})`,
      headSha: pair.headSha,
      postImage: "commit",
      target: Target.make({ ...target, base }),
    });
  }

  static pullRequest(pair: CommitPair, target: Target, pr: PullRequest) {
    return Ends.make({
      baseSha: pair.baseSha,
      baseTip: pr.baseRefOid,
      description: `PR #${pr.number} "${pr.title}" ${pr.baseRefName}...${pr.headRefName} (${pair.label}) ${pr.url}`,
      headSha: pair.headSha,
      postImage: "commit",
      target,
    });
  }
}
