import { DateTime, Effect } from "effect";

import type { SessionId } from "#platform/host-id.ts";
import { GitCommands, GitHistory, Host } from "#platform/platform.ts";
import { ActiveSeal } from "#records/active-seal.ts";
import { RecordDiscovery } from "#records/discovery.ts";

export const PAGE_SIZE = 50;

export const listExportReviews = Effect.fn("Directorate.listExportReviews")(
  function* listExportReviews(
    sessionID: SessionId,
    before: string | undefined
  ) {
    const store = yield* RecordDiscovery;
    const sessions = yield* ActiveSeal;
    const git = yield* GitCommands;

    const directory =
      (yield* sessions.directory(sessionID)) ??
      (yield* Host).location.directory;

    const repo = yield* git.root(directory);

    const roots = new Set([
      repo,
      ...(yield* (yield* GitHistory).worktrees(repo)),
    ]);

    const page = (yield* store.list())
      .filter(
        (seal) =>
          roots.has(seal.repo) && (before === undefined || seal.id < before)
      )
      .slice(0, PAGE_SIZE + 1);

    const active =
      before === undefined ? yield* sessions.active(sessionID) : undefined;

    return {
      activeSeal: active && roots.has(active.repo) ? active.id : undefined,
      nextBefore: page.length > PAGE_SIZE ? page[PAGE_SIZE - 1]?.id : undefined,
      now: DateTime.formatIso(yield* DateTime.now),
      reviews: page.slice(0, PAGE_SIZE).map((seal) => ({
        createdAt: DateTime.formatIso(seal.createdAt),
        description: seal.description.slice(0, 200),
        mode: seal.mode,
        profile: seal.profile?.name,
        reportedAt: seal.reportedAt && DateTime.formatIso(seal.reportedAt),
        seal: seal.id,
        target: seal.target.kind,
      })),
    };
  }
);
