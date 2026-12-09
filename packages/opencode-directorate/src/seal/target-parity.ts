import { Result, Schema } from "effect";

import { isCommitImage, PostImageSchema } from "#seal/target.ts";

export class TargetMismatch extends Schema.TaggedError<
  TargetMismatch,
  { readonly brand: unique symbol }
>()("TargetMismatch", { message: Schema.String }) {}

export const ParitySchema = Schema.Literals(["same", "advanced"]);

export type Parity = typeof ParitySchema.Type;

export const isAdvanced = Schema.is(ParitySchema.pick(["advanced"]));

const IMAGE_NAMES = Schema.Record(PostImageSchema, Schema.String).make({
  commit: "a commit",
  worktree: "the working tree",
});

/** The resolved identity a re-check compares before it reuses an earlier review's reads and findings. */
export class PinnedEnds extends Schema.Class<
  PinnedEnds,
  { readonly brand: unique symbol }
>("directorate/PinnedEnds")({
  baseSha: Schema.String,
  headSha: Schema.String,
  postImage: PostImageSchema,
  repo: Schema.String,
}) {
  parity(next: PinnedEnds) {
    if (next.repo !== this.repo) {
      return Result.fail(
        new TargetMismatch({
          message: `The re-check target is in ${next.repo}, not ${this.repo}. Start a new review instead.`,
        })
      );
    }

    if (isCommitImage(next.postImage) !== isCommitImage(this.postImage)) {
      return Result.fail(
        new TargetMismatch({
          message: `The earlier review sealed ${IMAGE_NAMES[this.postImage]}; this target seals ${IMAGE_NAMES[next.postImage]}. Its reads and findings cannot carry across: start a new review instead.`,
        })
      );
    }

    return Result.succeed(
      ParitySchema.make(
        next.baseSha === this.baseSha && next.headSha === this.headSha
          ? "same"
          : "advanced"
      )
    );
  }
}
