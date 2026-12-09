import { Schema } from "effect";

const opt = Schema.optional;

export const TargetKindSchema = Schema.Literals([
  "auto",
  "local",
  "commit",
  "range",
  "pr",
  "paths",
]);

export const PostImageSchema = Schema.Literals(["worktree", "commit"]);

export const isCommitImage = Schema.is(PostImageSchema.pick(["commit"]));

const isCommitKind = Schema.is(TargetKindSchema.pick(["commit"]));

const isPathsKind = Schema.is(TargetKindSchema.pick(["paths"]));

const isPrKind = Schema.is(TargetKindSchema.pick(["pr"]));

const isRangeKind = Schema.is(TargetKindSchema.pick(["range"]));

const LITERAL_SHA = /^[0-9a-f]{7,64}$/u;

export class Target extends Schema.Class<
  Target,
  { readonly brand: unique symbol }
>("directorate/Target")({
  base: opt(Schema.String),
  commit: opt(Schema.String),
  head: opt(Schema.String),
  kind: TargetKindSchema,
  paths: opt(Schema.Array(Schema.String)),
  pr: opt(Schema.String),
}) {
  get wholeFiles() {
    return isPathsKind(this.kind);
  }

  get isCommit() {
    return isCommitKind(this.kind);
  }

  get isPullRequest() {
    return isPrKind(this.kind);
  }

  get isRange() {
    return isRangeKind(this.kind);
  }

  pinsLiteralHead(headSha: string) {
    return (
      this.isCommit ||
      (this.isRange &&
        this.head !== undefined &&
        LITERAL_SHA.test(this.head) &&
        headSha.startsWith(this.head))
    );
  }
}
