import { Duration, Effect, Match, Schema } from "effect";

import { GitHistory, GitHub } from "#platform/platform.ts";
import {
  observedFingerprint,
  selectedCommitFingerprint,
} from "#seal/images.ts";
import type { Seal } from "#seal/record.ts";
import { CommitPair } from "#seal/resolved-ends.ts";
import {
  prMergeBase,
  rangeEnds,
  snapshotEnds,
} from "#seal/target-resolution.ts";

export class FreshnessUnchecked extends Schema.TaggedError<
  FreshnessUnchecked,
  { readonly brand: unique symbol }
>()("FreshnessUnchecked", { message: Schema.String }) {}

type PullRequestObservation = Effect.Success<
  ReturnType<(typeof GitHub.Service)["pr"]>
>;

const PullRequestFreshnessSchema = Schema.Literals([
  "headUnavailable",
  "baseUnavailable",
  "pinnedBase",
  "mergeBase",
]);

export class Current extends Schema.Class<
  Current,
  { readonly brand: unique symbol }
>("directorate/Current")({
  baseSha: Schema.String,
  baseTip: Schema.optional(Schema.String),
  fingerprint: Schema.String,
  headSha: Schema.String,
  unfetched: Schema.optional(Schema.String),
}) {
  static mutable(seal: Seal) {
    return Effect.gen(function* fingerprintMutable() {
      const baseSha = seal.pinsIndex
        ? yield* (yield* GitHistory).head(seal.repo)
        : seal.baseSha;

      const fingerprint = yield* observedFingerprint(
        seal,
        baseSha,
        seal.baseSigs
      );

      return Current.make({
        baseSha,
        fingerprint,
        headSha: seal.pinsIndex ? baseSha : seal.headSha,
      });
    });
  }

  static commit(seal: Seal, pair: CommitPair, baseTip?: string) {
    return selectedCommitFingerprint(seal.repo, pair, seal.target).pipe(
      Effect.map((fingerprint) => {
        const { baseSha, headSha } = pair;

        return Current.make(
          baseTip === undefined
            ? { baseSha, fingerprint, headSha }
            : { baseSha, baseTip, fingerprint, headSha }
        );
      })
    );
  }

  static unavailablePullRequestHead(seal: Seal, pr: PullRequestObservation) {
    const pair = CommitPair.make({ baseSha: "?", headSha: pr.headRefOid });

    return pair.fingerprint().pipe(
      Effect.map((fingerprint) =>
        Current.make({
          baseSha: seal.baseSha,
          baseTip: pr.baseRefOid,
          fingerprint,
          headSha: pair.headSha,
          unfetched: `PR head moved to ${pair.headSha.slice(0, 10)} (not fetched)`,
        })
      )
    );
  }

  static pullRequestFreshness(
    seal: Seal,
    pr: PullRequestObservation
  ): typeof PullRequestFreshnessSchema.Type {
    if (!pr.headFetched) {
      return "headUnavailable";
    }

    if (pr.baseFetched) {
      return "mergeBase";
    }

    return pr.headRefOid === seal.headSha && pr.baseRefOid === seal.baseTip
      ? "pinnedBase"
      : "baseUnavailable";
  }

  describing(seal: Seal) {
    return seal.pinsCommit
      ? CommitPair.make(this).repinning(seal.description)
      : seal.description;
  }
}

const currentPullRequest = Effect.fnUntraced(function* currentPullRequest(
  seal: Seal,
  selector: string
) {
  const pr = yield* (yield* GitHub).pr(seal.repo, selector);

  const atBase = (baseSha: string) =>
    Current.commit(
      seal,
      CommitPair.make({ baseSha, headSha: pr.headRefOid }),
      pr.baseRefOid
    );

  return yield* Match.value(Current.pullRequestFreshness(seal, pr)).pipe(
    Match.when("headUnavailable", () =>
      Current.unavailablePullRequestHead(seal, pr)
    ),
    Match.when("baseUnavailable", () =>
      Effect.fail(
        new FreshnessUnchecked({
          message: `the PR base moved to ${pr.baseRefOid.slice(0, 10)}, which is not fetched (git fetch origin ${pr.baseRefName})`,
        })
      )
    ),
    Match.when("pinnedBase", () => atBase(seal.baseSha)),
    Match.when("mergeBase", () =>
      Effect.flatMap(prMergeBase(seal.repo, pr), atBase)
    ),
    Match.exhaustive
  );
});

const currentEnds = Effect.fn("Directorate.currentEnds")(function* currentEnds(
  seal: Seal
) {
  const { target } = seal;

  if (!seal.pinsCommit) {
    return yield* Current.mutable(seal);
  }

  if (target.isPullRequest && target.pr !== undefined && target.pr !== "") {
    return yield* currentPullRequest(seal, target.pr);
  }

  if (target.wholeFiles && target.head !== undefined && target.head !== "") {
    const snapshot = yield* snapshotEnds(seal.repo, target);

    return yield* Current.commit(seal, CommitPair.make(snapshot));
  }

  const ends = target.isRange ? yield* rangeEnds(seal.repo, target) : seal;

  return yield* Current.commit(seal, CommitPair.make(ends));
});

const FRESHNESS_DEADLINE = Duration.seconds(20);

export const currentFingerprint = (seal: Seal, timeout = FRESHNESS_DEADLINE) =>
  Effect.timeoutOrElse(currentEnds(seal), {
    duration: timeout,
    orElse: () =>
      Effect.fail(
        new FreshnessUnchecked({
          message: `freshness check timed out after ${Duration.toSeconds(timeout)}s`,
        })
      ),
  });
