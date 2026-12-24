import { Struct, Result, Schema } from "effect";

import { sha256 } from "#platform/platform.ts";
import type { PullRequest } from "#platform/platform.ts";
import { isIndexImage, PostImageSchema, Target } from "#seal/target.ts";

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

export class Ends extends Schema.Class<Ends, { readonly brand: unique symbol }>(
  "directorate/Ends"
)({
  baseSha: CommitPairSchema.fields.baseSha,
  baseTip: Schema.optional(Schema.String),
  description: Schema.String,
  headSha: CommitPairSchema.fields.headSha,
  postImage: PostImageSchema,
  target: Target,
}) {
  described(this: Ends) {
    const { target } = this;

    const restrictions = [
      target.scope && !target.wholeFiles
        ? `under ${target.scope.join(", ")}`
        : undefined,
      target.exclude !== undefined && target.exclude.length > 0
        ? `excluding ${target.exclude.join(", ")}`
        : undefined,
      target.includeUntracked === false ? "tracked files only" : undefined,
      target.includeUntracked === true
        ? "including untracked files"
        : undefined,
    ].filter(Boolean);

    return restrictions.length
      ? Ends.make(
          Struct.assign(this, {
            description: [this.description, ...restrictions].join(" · "),
          })
        )
      : this;
  }

  static local(head: string, target: Target) {
    const sha = head.slice(0, 10);

    const fromCommit = isIndexImage(target.postImage)
      ? `staged changes (HEAD ${sha} → index)`
      : `local changes (staged, unstaged${target.untracked ? ", untracked" : ""}) vs HEAD ${sha}`;

    const description = target.fromIndex
      ? "unstaged changes (index → working tree)"
      : fromCommit;

    return Ends.make({
      baseSha: head,
      description,
      headSha: head,
      postImage: target.postImage,
      target,
    });
  }

  static beforeFirstCommit(head: string, dirty: boolean, target: Target) {
    return dirty
      ? Result.succeed(Ends.local(head, target))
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
    dirty: boolean,
    target: Target
  ) {
    if (!dirty && !ahead) {
      return Result.fail(
        new InvalidTarget({
          message: `No local changes, and HEAD has no commits beyond ${defaultBranch}. Ask the user what to review.`,
        })
      );
    }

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
    const { scope } = target;

    return Ends.make({
      baseSha: head,
      description: `files under ${(scope ?? ["the whole repository"]).join(", ")} at ${target.head ?? "HEAD"} ${head.slice(0, 10)}${target.head !== undefined && target.head !== "" ? "" : " plus working-tree edits"}`,
      headSha: head,
      postImage: target.postImage,
      target,
    });
  }

  static commit(pair: CommitPair, target: Target) {
    return Ends.make({
      baseSha: pair.baseSha,
      description: `commit ${pair.headSha.slice(0, 10)}`,
      headSha: pair.headSha,
      postImage: "commit",
      target: Target.make(
        Struct.assign(target, { head: undefined, commit: pair.headSha })
      ),
    });
  }

  static range(pair: CommitPair, target: Target, base: string, head: string) {
    return Ends.make({
      baseSha: pair.baseSha,
      description: target.direct
        ? `${base}..${head} (${pair.label})`
        : `${base}...${head} (merge-base ${pair.label})`,
      headSha: pair.headSha,
      postImage: "commit",
      target: Target.make(Struct.assign(target, { base })),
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
