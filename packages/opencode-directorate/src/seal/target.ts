import { Struct, Result, Schema } from "effect";

import { FileSelection, scopeOf } from "#exclusions.ts";

const opt = Schema.optional;

export const TargetKindSchema = Schema.Literals([
  "auto",
  "local",
  "commit",
  "range",
  "pr",
  "paths",
  "staged",
  "unstaged",
  "compare",
  "since",
]);

export const PostImageSchema = Schema.Literals(["worktree", "commit", "index"]);
export const isCommitImage = Schema.is(PostImageSchema.pick(["commit"]));
export const isIndexImage = Schema.is(PostImageSchema.pick(["index"]));
export const isWorktreeImage = Schema.is(PostImageSchema.pick(["worktree"]));

export const BaseImageSchema = Schema.Literals(["commit", "index", "seal"]);
const isIndexBase = Schema.is(BaseImageSchema.pick(["index"]));
const isSealBase = Schema.is(BaseImageSchema.pick(["seal"]));

const SelectionSchema = Schema.TaggedUnion({
  Diff: { from: BaseImageSchema, to: PostImageSchema },
  Snapshot: { at: PostImageSchema },
});

const { Diff, Snapshot } = SelectionSchema.cases;
const local = Diff.make({ from: "commit", to: "worktree" });
const revisions = Diff.make({ from: "commit", to: "commit" });
const atRevision = Snapshot.make({ at: "commit" });

const selections = Schema.Record(TargetKindSchema, SelectionSchema).make({
  auto: local,
  local,
  staged: Diff.make({ from: "commit", to: "index" }),
  unstaged: Diff.make({ from: "index", to: "worktree" }),
  since: Diff.make({ from: "seal", to: "worktree" }),
  commit: revisions,
  range: revisions,
  compare: revisions,
  pr: revisions,
  paths: Snapshot.make({ at: "worktree" }),
});

const isSnapshot = SelectionSchema.isAnyOf(["Snapshot"]);
const isCommitKind = Schema.is(TargetKindSchema.pick(["commit"]));
const isPrKind = Schema.is(TargetKindSchema.pick(["pr"]));
const isRangeKind = Schema.is(TargetKindSchema.pick(["range", "compare"]));
const isDirectKind = Schema.is(TargetKindSchema.pick(["compare"]));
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
  since: opt(Schema.String),
  exclude: opt(Schema.Array(Schema.String)),
  includeUntracked: opt(Schema.Boolean),
}) {
  get selection() {
    const selection = selections[this.kind];

    return isSnapshot(selection) && this.head !== undefined && this.head !== ""
      ? atRevision
      : selection;
  }

  get wholeFiles() {
    return isSnapshot(this.selection);
  }

  get postImage() {
    const { selection } = this;

    return isSnapshot(selection) ? selection.at : selection.to;
  }

  get baseImage() {
    const { selection } = this;

    return isSnapshot(selection)
      ? BaseImageSchema.make("commit")
      : selection.from;
  }

  get fromIndex() {
    return isIndexBase(this.baseImage);
  }

  get fromSeal() {
    return isSealBase(this.baseImage);
  }

  get usesIndex() {
    return this.fromIndex || isIndexImage(this.postImage);
  }

  get untracked() {
    return (
      isWorktreeImage(this.postImage) &&
      (this.includeUntracked ?? !this.fromIndex)
    );
  }

  get scope(): readonly string[] | undefined {
    return scopeOf(this.paths);
  }

  get restricted() {
    return this.scope !== undefined || (this.exclude?.length ?? 0) > 0;
  }

  get files() {
    return FileSelection.make({
      paths: this.scope,
      exclude: this.exclude,
      untracked: this.untracked,
    });
  }

  includes(path: string) {
    return this.files.includes(path);
  }

  /** A named scope or earlier seal is an upper bound on the requested paths. */
  within(this: Target, parent: Target) {
    if (
      parent.scope &&
      this.paths &&
      (!this.scope || this.scope.some((p) => !parent.includes(p)))
    ) {
      return Result.fail(
        "The requested paths extend outside the selected target."
      );
    }

    const parentItems = parent.exclude ?? [];
    const excludeItems = this.exclude ?? [];
    const exclude = [...new Set([...parentItems, ...excludeItems])];

    const excludeFields = exclude.length ? { exclude } : {};

    return Result.succeed(
      Target.make(
        Struct.assign(this, {
          paths: this.paths ?? parent.paths,
          ...excludeFields,
        })
      )
    );
  }

  get direct() {
    return isDirectKind(this.kind);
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
      ((this.isRange || this.wholeFiles) &&
        this.head !== undefined &&
        LITERAL_SHA.test(this.head) &&
        headSha.startsWith(this.head))
    );
  }
}
