import { Effect, Predicate, Schema } from "effect";

import { exclusionReason } from "#exclusions.ts";
import {
  GitCommands,
  GitHistory,
  GitListing,
  IO_CONCURRENCY,
  isDeletedSignature,
  isDeletion,
  isRename,
  Worktree,
} from "#platform/platform.ts";
import { CaptureArtifacts } from "#records/records.ts";
import { captureWholeFiles } from "#seal/capture-paths.ts";
import { assemble, buildRegions } from "#seal/diff.ts";
import type { Current } from "#seal/freshness.ts";
import {
  captureIndex,
  copyBaseline,
  imageFingerprint,
  isWithheldSignature,
  withheldOrigin,
  observedFingerprint,
  observedSignatures,
  selectedCommitFingerprint,
} from "#seal/images.ts";
import { RawDiff } from "#seal/raw-diff.ts";
import type { Piece } from "#seal/raw-diff.ts";
import type { Seal } from "#seal/record.ts";
import { Changes } from "#seal/region.ts";
import { CommitPair } from "#seal/resolved-ends.ts";
import { isWorktreeImage } from "#seal/target.ts";
import {
  baselinePiece,
  untrackedPiece,
  unwatchedPiece,
} from "#seal/version-patch.ts";

const RAW_DIFF = [
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "-M",
  "--unified=3",
  "--raw",
  "-z",
  "-p",
];

const decodeRawDiff = Schema.decodeEffect(RawDiff);

export class CaptureDrift extends Schema.TaggedError<
  CaptureDrift,
  { readonly brand: unique symbol }
>()("CaptureDrift", { reason: Schema.String }) {}

const isCaptureDrift = Schema.is(CaptureDrift);

class CaptureFailed extends Schema.TaggedError<
  CaptureFailed,
  { readonly brand: unique symbol }
>()("CaptureFailed", { message: Schema.String }) {}

export const retryCaptureOnDrift =
  (message: string) =>
  <A, E, R>(self: Effect.Effect<A, E | CaptureDrift, R>) =>
    self.pipe(
      Effect.retry({
        times: 2,
        while: isCaptureDrift,
      }),
      Effect.catchIf(isCaptureDrift, (drift) =>
        Effect.fail(
          new CaptureFailed({
            message: `${message} Last attempt: ${drift.reason}.`,
          })
        )
      )
    );

const patchEnds = (seal: Seal) => {
  if (seal.pinsCommit) {
    return [seal.baseSha, seal.headSha];
  }

  if (seal.pinsIndex) {
    return ["--cached", "--ita-invisible-in-index", seal.baseSha];
  }

  return seal.target.fromIndex ? [] : [seal.baseSha];
};

/** Git forgets the origin of a rename when a pathspec selects only its destination. */
const withheldOrigins = Effect.fnUntraced(function* withheldOrigins(
  seal: Seal
) {
  const { target } = seal;
  const origins = new Map<string, string>();

  if (target.usesIndex || (!target.restricted && !target.fromSeal)) {
    return origins;
  }

  const git = yield* GitCommands;
  const ends = patchEnds(seal);

  const fields = (yield* git.run(seal.repo, [
    "diff",
    "--name-status",
    "-z",
    "-M",
    "--diff-filter=R",
    ...ends,
    "--",
  ])).split("\0");

  for (let i = 0; i + 2 < fields.length; i += 3) {
    const from = fields[i + 1];
    const to = fields[i + 2];

    if (
      from !== undefined &&
      from !== "" &&
      to !== undefined &&
      to !== "" &&
      Boolean(exclusionReason(from))
    ) {
      origins.set(to, from);
    }
  }

  return origins;
});

const readTrackedPatch = Effect.fnUntraced(function* readTrackedPatch(
  git: typeof GitCommands.Service,
  seal: Seal
) {
  const { target } = seal;
  const { files } = target;

  const targetItems = target.fromSeal ? ["--no-renames"] : [];
  const args = [...RAW_DIFF, ...targetItems, ...patchEnds(seal), "--"];

  const paths = files.paths ?? [];

  // Why: exclude before Git generates the patch, retaining rename detection inside the selection.
  const raw =
    files.exclude !== undefined && files.exclude.length > 0
      ? yield* git.runWithEnv(
          seal.repo,
          [
            ...args,
            ...paths.map((p) => `:(literal)${p}`),
            ...files.exclude.map((p) => `:(exclude,literal)${p}`),
          ],
          { GIT_LITERAL_PATHSPECS: "0" }
        )
      : yield* git.run(seal.repo, [...args, ...paths]);

  return yield* decodeRawDiff(raw).pipe(
    Effect.map((pieces) => pieces.filter((p) => files.includes(p.path))),
    Effect.mapError((e) =>
      seal.pinsCommit
        ? new CaptureFailed({
            message: `git listed different files than it diffed for ${seal.description}: ${e.message}`,
          })
        : new CaptureDrift({
            reason: `git listed different files than it diffed: ${e.message}`,
          })
    )
  );
});

const pathsGitReadDifferently = (
  tracked: readonly Piece[],
  unwatched: readonly string[],
  sigs: Readonly<Record<string, string>> | undefined
) =>
  new Set([
    ...unwatched,
    ...tracked.flatMap((p) =>
      !isDeletion(p.code) && isDeletedSignature(sigs?.[p.path]) ? [p.path] : []
    ),
  ]);

const captureDiff = Effect.fn("Directorate.captureDiff")(function* captureDiff(
  seal: Seal,
  unwatched: readonly string[],
  sigs: Readonly<Record<string, string>> | undefined,
  baseSigs: Readonly<Record<string, string>> | undefined
) {
  const git = yield* GitCommands;
  const { target } = seal;
  const overlay = target.fromSeal ? (baseSigs ?? {}) : {};
  const selected = target.files;

  const tracked = (yield* readTrackedPatch(git, seal)).filter(
    (p) => !Object.hasOwn(overlay, p.path)
  );

  const untracked = target.untracked
    ? (yield* (yield* GitListing).untracked(seal.repo, target.scope)).filter(
        (p) => selected.includes(p) && !Object.hasOwn(overlay, p)
      )
    : [];

  const prior = yield* Effect.forEach(
    Object.entries(overlay),
    ([path, sig]) => baselinePiece(seal, path, sig, sigs?.[path]),
    { concurrency: IO_CONCURRENCY }
  );

  const untrackedNames = new Set(untracked);

  const replacements = new Map(
    tracked
      .filter((p) => isDeletion(p.code) && untrackedNames.has(p.path))
      .map((p) => [p.path, p])
  );

  const extra = yield* Effect.forEach(
    untracked,
    (f) => untrackedPiece(seal.repo, f, seal.baseSha, replacements.get(f)),
    { concurrency: IO_CONCURRENCY }
  );

  const rediffNames = pathsGitReadDifferently(
    tracked,
    unwatched.filter((p) => !Object.hasOwn(overlay, p)),
    sigs
  );

  const misread = tracked.filter((p) => rediffNames.has(p.path));

  const rediffed = yield* Effect.forEach(
    [
      ...Array.from(rediffNames, (path) => ({ path, removed: false })),
      ...misread.flatMap((p) =>
        isRename(p.code) && p.oldPath !== undefined
          ? [{ path: p.oldPath, removed: true }]
          : []
      ),
    ],
    Effect.fnUntraced(function* rediff({ path, removed }) {
      const indexed = target.fromIndex ? baseSigs?.[path] : undefined;

      return indexed !== undefined && indexed !== ""
        ? yield* baselinePiece(seal, path, indexed, sigs?.[path])
        : yield* unwatchedPiece(seal.repo, path, seal.baseSha, removed);
    }),
    { concurrency: IO_CONCURRENCY }
  );

  const pieces = [
    ...prior.filter(Predicate.isNotUndefined),
    ...tracked.filter(
      (p) => replacements.get(p.path) !== p && !rediffNames.has(p.path)
    ),
    ...extra.filter(Predicate.isNotUndefined),
    ...rediffed.filter(Predicate.isNotUndefined),
  ];

  const origins = yield* withheldOrigins(seal);

  const { text, files, lines } = assemble(
    pieces.map((piece) => {
      const oldPath =
        origins.get(piece.path) ??
        withheldOrigin(baseSigs?.[piece.path]) ??
        withheldOrigin(sigs?.[piece.path]);

      if (oldPath !== undefined && oldPath !== "") {
        return { ...piece, oldPath };
      }

      return isWithheldSignature(baseSigs?.[piece.path]) ||
        isWithheldSignature(sigs?.[piece.path])
        ? { ...piece, lines: [] }
        : piece;
    })
  );

  const regions = yield* buildRegions(files, lines);

  return {
    files: files.map((f) => f.entry),
    regions,
    text,
  };
});

const signAndSnapshot = (
  store: typeof CaptureArtifacts.Service,
  wt: typeof Worktree.Service,
  seal: Seal,
  changed: readonly string[],
  gone: ReadonlySet<string>
) =>
  Effect.forEach(
    changed,
    Effect.fnUntraced(function* signed(path) {
      const { entry, sig } = yield* wt.signature(seal.repo, path, gone);

      if (entry?.buf !== undefined && exclusionReason(path) === undefined) {
        yield* store.writeSnapshot(seal, path, entry.buf);
      }

      return [path, sig] as const;
    }),
    { concurrency: IO_CONCURRENCY }
  );

export const capture = Effect.fn("Directorate.capture")(function* capture(
  seal: Seal,
  beforeCapture?: () => Effect.Effect<void>,
  prior?: Seal
) {
  const store = yield* CaptureArtifacts;
  const wt = yield* Worktree;
  yield* store.resetSnapshot(seal);
  const { target } = seal;
  const index = target.usesIndex ? yield* captureIndex(seal) : undefined;

  const baseline = target.fromIndex ? index : undefined;

  const baseSigs = target.fromSeal
    ? yield* copyBaseline(seal, prior)
    : baseline;

  const {
    gone,
    hidden,
    names: changed,
  } = isWorktreeImage(seal.postImage)
    ? yield* wt.changes(
        seal.repo,
        target.fromIndex ? undefined : seal.baseSha,
        target.files
      )
    : { gone: new Set<string>(), hidden: [], names: [] };

  const signed = yield* signAndSnapshot(store, wt, seal, changed, gone);

  const post = seal.pinsIndex ? index : Object.fromEntries(signed);
  const sigs = seal.pinsCommit ? undefined : post;

  if (beforeCapture) {
    yield* beforeCapture();
  }

  const { text, files, regions } = target.wholeFiles
    ? yield* captureWholeFiles(seal, new Set(changed))
    : yield* captureDiff(seal, hidden, sigs, baseSigs);

  yield* Effect.forEach(
    files.filter(
      (f) =>
        (f.oldPath !== undefined &&
          f.oldPath !== "" &&
          (exclusionReason(f.oldPath) ?? "") !== "") ||
        isWithheldSignature(baseSigs?.[f.path])
    ),
    (f) => store.dropSnapshot(seal, f.path),
    { concurrency: 1, discard: true }
  );
  yield* store.writeDiff(seal, text);

  const sealItems = seal.target.wholeFiles
    ? files.filter((f) => f.isDeleted).map((f) => f.path)
    : [];

  const deleted = [
    ...new Set([
      ...Object.entries(sigs ?? {})
        .filter(([, sig]) => isDeletedSignature(sig))
        .map(([f]) => f),
      ...sealItems,
    ]),
  ].toSorted();

  const fingerprint = seal.pinsCommit
    ? yield* selectedCommitFingerprint(seal.repo, CommitPair.make(seal), target)
    : yield* observedFingerprint(seal, seal.baseSha, baseSigs);

  if (sigs && (yield* imageFingerprint(seal, sigs, baseSigs)) !== fingerprint) {
    return yield* new CaptureDrift({
      reason: "files changed between signing and the closing fingerprint",
    });
  }

  if (
    target.usesIndex &&
    (yield* (yield* GitHistory).head(seal.repo)) !== seal.baseSha
  ) {
    return yield* new CaptureDrift({
      reason: "HEAD moved during index capture",
    });
  }

  return seal.withContainment(
    seal.containment.captured({
      baseSigs,
      deleted,
      files,
      fingerprint,
      regions,
      sigs,
    })
  );
});

const changedSignatures = (
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>
) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((path) => before[path] !== after[path])
    .toSorted();

const mutableChanges = (
  seal: Seal,
  sigs: Readonly<Record<string, string>>,
  baseSigs?: Readonly<Record<string, string>>
) => {
  const base = changedSignatures(seal.baseSigs ?? {}, baseSigs ?? {});
  const files = changedSignatures(seal.sigs ?? {}, sigs);

  return Changes.make({
    baseMoved: base.length > 0,
    files: [...new Set([...files, ...base])].toSorted(),
  });
};

export const changesSinceSeal = Effect.fn("Directorate.changesSinceSeal")(
  function* changesSinceSeal(
    seal: Seal,
    cur: Pick<Current, "baseSha" | "headSha" | "unfetched">,
    cited?: ReadonlySet<string>
  ) {
    if (cur.unfetched !== undefined && cur.unfetched !== "") {
      return Changes.make({
        baseMoved: false,
        files: [],
        unfetched: cur.unfetched,
      });
    }

    if (!seal.pinsCommit) {
      const { sigs, baseSigs } = yield* observedSignatures(
        seal.repo,
        cur.baseSha,
        seal.target
      );

      const changes = mutableChanges(
        seal,
        sigs,
        seal.target.fromSeal ? seal.baseSigs : baseSigs
      );

      if (cur.baseSha === seal.baseSha) {
        return changes;
      }

      const moved = yield* (yield* GitListing).diffNames(
        seal.repo,
        seal.baseSha,
        cur.baseSha
      );

      return Changes.make({
        baseMoved: true,
        files: [
          ...new Set([
            ...changes.files,
            ...moved.filter((p) => seal.target.includes(p)),
          ]),
        ].toSorted(),
      });
    }

    const listing = yield* GitListing;

    const [heads, bases] = yield* Effect.all(
      [
        listing.diffNames(seal.repo, seal.headSha, cur.headSha),
        listing.diffNames(seal.repo, seal.baseSha, cur.baseSha),
      ],
      { concurrency: 2 }
    );

    const moved = new Set([...heads, ...bases]);

    return Changes.make({
      baseMoved: cur.baseSha !== seal.baseSha,
      files: [...moved].filter((p) => seal.target.includes(p)).toSorted(),
      movedEvidence: cited ? [...cited].filter((p) => moved.has(p)) : undefined,
    });
  }
);

export const changedBetween = Effect.fn("Directorate.changedBetween")(
  function* changedBetween(
    seal: Seal,
    captured: Seal,
    cited: ReadonlySet<string>
  ) {
    if (seal.pinsCommit) {
      return yield* changesSinceSeal(seal, captured, cited);
    }

    const changes = mutableChanges(
      seal,
      captured.sigs ?? {},
      captured.baseSigs
    );

    const { files } = changes;

    if (captured.baseSha === seal.baseSha) {
      return changes;
    }

    const bases = yield* (yield* GitListing).diffNames(
      seal.repo,
      seal.baseSha,
      captured.baseSha
    );

    return Changes.make({
      baseMoved: true,
      files: [
        ...new Set([...files, ...bases.filter((p) => seal.target.includes(p))]),
      ].toSorted(),
    });
  }
);
