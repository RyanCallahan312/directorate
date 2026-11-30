import { DateTime, Effect, FileSystem, Path, Schema } from "effect";

import { Host } from "../platform/platform.ts";
import { publishFinishedArchive } from "./archive.ts";
import { copyReview } from "./export-copy.ts";
import { collectSessionExports } from "./export-sessions.ts";
import { Records, sealIdOf } from "./repository.ts";

export { copyReview } from "./export-copy.ts";

export { listExportReviews, PAGE_SIZE } from "./export-list.ts";

const ExportManifest = Schema.fromJsonString(
  Schema.Struct({
    artifacts: Schema.Array(Schema.String),
    exportedAt: Schema.String,
    formatVersion: Schema.Literal(1),
    missingArtifacts: Schema.Array(Schema.String),
    openCodeVersion: Schema.String,
    reported: Schema.Boolean,
    runsWithoutSession: Schema.Array(Schema.String),
    seal: Schema.String,
    sessions: Schema.Array(
      Schema.Struct({
        error: Schema.optional(Schema.String),
        id: Schema.String,
        log: Schema.optional(Schema.String),
        transcript: Schema.optional(Schema.String),
      })
    ),
  }),
  { space: 2 }
);

const encodeManifest = Schema.encodeEffect(ExportManifest);

export const exportReview = Effect.fn("Directorate.exportReview")(
  function* exportReview(seal: string) {
    const host = yield* Host;
    const store = yield* Records;
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const id = yield* sealIdOf(seal, "lookup");
    yield* store.load(id);
    const output = paths.resolve(store.root, "exports");
    yield* fs.makeDirectory(output, { mode: 0o700, recursive: true });

    const staging = yield* fs.makeTempDirectoryScoped({
      directory: output,
      prefix: ".export-",
    });

    yield* fs.makeDirectory(paths.join(staging, "sessions"));
    const { sessionIds, ...review } = yield* copyReview(id, staging);
    const sessionExports = yield* collectSessionExports(sessionIds, staging);

    const manifest = yield* encodeManifest({
      ...review,
      exportedAt: DateTime.formatIso(yield* DateTime.now),
      formatVersion: 1,
      openCodeVersion: host.app.version,
      sessions: sessionExports,
    });

    yield* fs.writeFileString(paths.join(staging, "manifest.json"), manifest);
    const archive = yield* publishFinishedArchive(id, output, staging);

    const incomplete =
      sessionExports.some((entry) => entry.error) ||
      review.missingArtifacts.length ||
      review.runsWithoutSession.length;

    return `Exported ${id} to ${archive}.${incomplete ? " Some review data was unavailable; see manifest.json." : ""} This archive is unredacted and may contain private code, prompts, and tool output. Nothing was uploaded.`;
  },
  Effect.scoped
);
