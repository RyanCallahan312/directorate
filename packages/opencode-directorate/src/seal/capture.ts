import { Effect, Predicate, Schema } from "effect";

import { exclusionReason, scopeOf } from "#exclusions.ts";
import {
  GitCommands,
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
import { RawDiff } from "#seal/raw-diff.ts";
import type { Piece } from "#seal/raw-diff.ts";
import type { Seal } from "#seal/record.ts";
import { Changes } from "#seal/region.ts";
import { endsFingerprint } from "#seal/resolved-ends.ts";
import { untrackedPiece, unwatchedPiece } from "#seal/version-patch.ts";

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

const readTrackedPatch = Effect.fnUntraced(function* readTrackedPatch(
  git: typeof GitCommands.Service,
  seal: Seal,
  scope: readonly string[] | undefined
) {
  return yield* decodeRawDiff(
    yield* git.run(
      seal.repo,
      seal.pinsCommit
        ? [...RAW_DIFF, seal.baseSha, seal.headSha]
        : [...RAW_DIFF, seal.baseSha, "--", ...(scope ?? [])]
    )
  ).pipe(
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
  scope: readonly string[] | undefined,
  unwatched: readonly string[],
  sigs: Readonly<Record<string, string>> | undefined
) {
  const git = yield* GitCommands;
  const tracked = yield* readTrackedPatch(git, seal, scope);

  const untracked = seal.pinsCommit
    ? []
    : yield* (yield* GitListing).untracked(seal.repo, scope);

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

  const rediffNames = pathsGitReadDifferently(tracked, unwatched, sigs);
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
    ({ path, removed }) =>
      unwatchedPiece(seal.repo, path, seal.baseSha, removed),
    { concurrency: IO_CONCURRENCY }
  );

  const { text, files, lines } = assemble([
    ...tracked.filter(
      (p) => replacements.get(p.path) !== p && !rediffNames.has(p.path)
    ),
    ...extra.filter(Predicate.isNotUndefined),
    ...rediffed.filter(Predicate.isNotUndefined),
  ]);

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

      if (entry?.buf !== undefined && !exclusionReason(path)) {
        yield* store.writeSnapshot(seal, path, entry.buf);
      }

      return [path, sig] as const;
    }),
    { concurrency: IO_CONCURRENCY }
  );

export const capture = Effect.fn("Directorate.capture")(function* capture(
  seal: Seal,
  scope: readonly string[] | undefined,
  beforeCapture?: () => Effect.Effect<void>
) {
  const store = yield* CaptureArtifacts;
  const wt = yield* Worktree;
  const top = seal.repo;
  const worktree = !seal.pinsCommit;
  yield* store.resetSnapshot(seal);

  const {
    gone,
    hidden,
    names: changed,
  } = worktree
    ? yield* (yield* GitListing).changes(top, seal.baseSha, scope)
    : { gone: new Set<string>(), hidden: [], names: [] };

  const signed = yield* signAndSnapshot(store, wt, seal, changed, gone);

  if (beforeCapture) {
    yield* beforeCapture();
  }

  const sigs = worktree ? Object.fromEntries(signed) : undefined;

  const { text, files, regions } = seal.target.wholeFiles
    ? yield* captureWholeFiles(top, scope, new Set(changed))
    : yield* captureDiff(seal, scope, hidden, sigs);

  yield* Effect.forEach(
    files.filter((f) => f.oldPath && exclusionReason(f.oldPath)),
    (f) => store.dropSnapshot(seal, f.path),
    { concurrency: 1, discard: true }
  );
  yield* store.writeDiff(seal, text);

  const deleted = [
    ...new Set([
      ...signed.filter(([, sig]) => isDeletedSignature(sig)).map(([f]) => f),
      ...(seal.target.wholeFiles
        ? files.filter((f) => f.isDeleted).map((f) => f.path)
        : []),
    ]),
  ].toSorted();

  const fingerprint = yield* endsFingerprint(top, {
    baseSha: seal.baseSha,
    headSha: seal.headSha,
    postImage: seal.postImage,
    scope,
  });

  if (sigs && (yield* wt.fingerprintOf(seal.baseSha, sigs)) !== fingerprint) {
    return yield* new CaptureDrift({
      reason: "files changed between signing and the closing fingerprint",
    });
  }

  return seal.withContainment(
    seal.containment.captured({ deleted, files, fingerprint, regions, sigs })
  );
});

const changedSignatures = (
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>
) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((path) => before[path] !== after[path])
    .toSorted();

export const changesSinceSeal = Effect.fn("Directorate.changesSinceSeal")(
  function* changesSinceSeal(
    seal: Seal,
    cur: Pick<Current, "baseSha" | "headSha" | "unfetched">
  ) {
    if (cur.unfetched) {
      return Changes.make({
        baseMoved: false,
        files: [],
        unfetched: cur.unfetched,
      });
    }

    if (!seal.pinsCommit) {
      return Changes.make({
        baseMoved: false,
        files: changedSignatures(
          seal.sigs ?? {},
          yield* (yield* Worktree).sigs(
            seal.repo,
            seal.baseSha,
            scopeOf(seal.target.paths)
          )
        ),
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

    return Changes.make({
      baseMoved: cur.baseSha !== seal.baseSha,
      files: [...new Set([...heads, ...bases])].toSorted(),
    });
  }
);

export const changedBetween = Effect.fn("Directorate.changedBetween")(
  function* changedBetween(seal: Seal, captured: Seal) {
    if (seal.pinsCommit) {
      return yield* changesSinceSeal(seal, captured);
    }

    const files = changedSignatures(seal.sigs ?? {}, captured.sigs ?? {});

    if (captured.baseSha === seal.baseSha) {
      return Changes.make({ baseMoved: false, files });
    }

    const bases = yield* (yield* GitListing).diffNames(
      seal.repo,
      seal.baseSha,
      captured.baseSha
    );

    return Changes.make({
      baseMoved: true,
      files: [...new Set([...files, ...bases])].toSorted(),
    });
  }
);
