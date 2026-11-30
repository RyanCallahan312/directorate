// Directorate capture: a target's diff, snapshot, and regions captured into a seal's generation, and the drift check that
// tells whether the sealed code moved since.
import { Effect, Predicate, Schema } from "effect";

import { exclusionReason, scopeOf } from "../exclusions.ts";
import {
  Git,
  IO_CONCURRENCY,
  isDeletedSignature,
  isDeletion,
  isRename,
  Worktree,
} from "../platform/platform.ts";
import { Records } from "../records/records.ts";
import { captureWholeFiles } from "./capture-paths.ts";
import { assemble, buildRegions } from "./diff.ts";
import { endsFingerprint } from "./ends.ts";
import type { Current } from "./ends.ts";
import { RawDiff } from "./raw-diff.ts";
import type { Piece } from "./raw-diff.ts";
import type { Seal } from "./record.ts";
import { Changes } from "./region.ts";
import { untrackedPiece, unwatchedPiece } from "./version-patch.ts";

/** Raw records (exact names) and the patch, in one run so they describe the same tree. */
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

/** An edit landed while capturing, or so it seemed for the reason given; the capture is retried. */
export class CaptureDrift extends Schema.TaggedError<
  CaptureDrift,
  { readonly brand: unique symbol }
>()("CaptureDrift", { reason: Schema.String }) {}

const isCaptureDrift = Schema.is(CaptureDrift);

/** The target could not be captured consistently. */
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

export { retryCaptureOnDrift as settled };

const readTrackedPatch = Effect.fnUntraced(function* readTrackedPatch(
  git: typeof Git.Service,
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
  const git = yield* Git;
  const tracked = yield* readTrackedPatch(git, seal, scope);

  const untracked = seal.pinsCommit
    ? []
    : yield* git.untracked(seal.repo, scope);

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

  const { text, files } = assemble([
    ...tracked.filter(
      (p) => replacements.get(p.path) !== p && !rediffNames.has(p.path)
    ),
    ...extra.filter(Predicate.isNotUndefined),
    ...rediffed.filter(Predicate.isNotUndefined),
  ]);

  const regions = yield* buildRegions(files, text);

  return {
    files: files.map((f) => f.entry),
    regions,
    text,
  };
});

/** The seal's next generation, re-pinned to ends that moved; capture fills it. */
export const repinned = (
  seal: Seal,
  ends: Pick<Seal, "baseSha" | "baseTip" | "description" | "headSha">
) => seal.withContainment(seal.containment.repinned(ends));

const signAndSnapshot = (
  store: typeof Records.Service,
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

/**
 * The seal's ends captured into its current generation: signatures and snapshot, then the diff, file list, regions, and
 * tombstones. Worktree files are read twice: once to sign and snapshot them, once for the closing fingerprint. Any edit
 * after signing shows up as a difference between the two, which fails with CaptureDrift so the caller retries.
 */
export const capture = Effect.fn("Directorate.capture")(function* capture(
  seal: Seal,
  scope: readonly string[] | undefined,
  beforeCapture?: () => Effect.Effect<void>
) {
  const store = yield* Records;
  const wt = yield* Worktree;
  const top = seal.repo;
  const worktree = !seal.pinsCommit;
  yield* store.resetSnapshot(seal);

  const {
    gone,
    hidden,
    names: changed,
  } = worktree
    ? yield* (yield* Git).changes(top, seal.baseSha, scope)
    : { gone: new Set<string>(), hidden: [], names: [] };

  const signed = yield* signAndSnapshot(store, wt, seal, changed, gone);

  if (beforeCapture) {
    yield* beforeCapture();
  }

  const sigs = worktree ? Object.fromEntries(signed) : undefined;

  const { text, files, regions } = seal.target.wholeFiles
    ? yield* captureWholeFiles(top, scope, new Set(changed))
    : yield* captureDiff(seal, scope, hidden, sigs);

  // A file renamed from a withheld path is withheld too: its content came from there.
  yield* Effect.forEach(
    files.filter((f) => f.oldPath && exclusionReason(f.oldPath)),
    (f) => store.dropSnapshot(seal, f.path),
    { discard: true }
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

/** What differs between the seal and `cur`: the files, and for commit pairs whether the base moved. */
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

    const git = yield* Git;

    const [heads, bases] = yield* Effect.all(
      [
        git.diffNames(seal.repo, seal.headSha, cur.headSha),
        git.diffNames(seal.repo, seal.baseSha, cur.baseSha),
      ],
      { concurrency: 2 }
    );

    return Changes.make({
      baseMoved: cur.baseSha !== seal.baseSha,
      files: [...new Set([...heads, ...bases])].toSorted(),
    });
  }
);

/** What differs between a seal and a later capture of the same target. */
export const changedBetween = (seal: Seal, captured: Seal) =>
  seal.pinsCommit
    ? changesSinceSeal(seal, captured)
    : Effect.succeed(
        Changes.make({
          baseMoved: false,
          files: changedSignatures(seal.sigs ?? {}, captured.sigs ?? {}),
        })
      );
