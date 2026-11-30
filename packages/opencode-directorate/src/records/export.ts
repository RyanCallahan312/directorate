import { DateTime, Effect, FileSystem, Path, Result, Schema } from "effect";

import { Host, command } from "../platform/platform.ts";
import { decodeUtf8 } from "../platform/utf8.ts";
import { publishFinishedArchive } from "./archive.ts";
import { copyReview } from "./export-copy.ts";
import { Records, sealIdOf } from "./repository.ts";

export { copyReview } from "./export-copy.ts";

export { listExportReviews, PAGE_SIZE } from "./export-list.ts";

const TIMEOUT = 120_000;
const SESSION_ID = /^ses[\w-]+$/u;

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

const transcriptId = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      info: Schema.Struct({ id: Schema.String }),
      messages: Schema.Array(Schema.Unknown),
    })
  )
);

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

    const sessionExports = yield* Effect.forEach(
      sessionIds,
      Effect.fnUntraced(function* exportSession(session) {
        if (!SESSION_ID.test(session)) {
          return { error: "Invalid OpenCode session ID", id: session };
        }

        // shortcut: the plugin context doesn't expose transcript/log reads; use the OpenCode CLI until it does.
        const transcript = yield* command(
          "opencode",
          ["session", "export", session],
          { timeout: TIMEOUT }
        ).pipe(Effect.result);

        const log = yield* command(
          "opencode",
          [
            "api",
            "get",
            `/api/experimental/session/${session}/log?follow=false`,
          ],
          { timeout: TIMEOUT }
        ).pipe(Effect.result);

        const exportedTranscript =
          Result.isSuccess(transcript) &&
          transcriptId(decodeUtf8(transcript.success)).valueOrUndefined?.info
            .id === session
            ? `sessions/${session}.json`
            : undefined;

        const exportedLog = Result.isSuccess(log)
          ? `sessions/${session}.sse`
          : undefined;

        if (exportedTranscript && Result.isSuccess(transcript)) {
          yield* fs.writeFile(
            paths.join(staging, exportedTranscript),
            transcript.success
          );
        }

        if (exportedLog && Result.isSuccess(log)) {
          yield* fs.writeFile(paths.join(staging, exportedLog), log.success);
        }

        const unavailable = [
          !exportedTranscript && "transcript",
          !exportedLog && "event log",
        ].filter(Boolean);

        return {
          error: unavailable.length
            ? `Could not export ${unavailable.join(" or ")} from the OpenCode CLI. Check that it can reach this session's server.`
            : undefined,
          id: session,
          log: exportedLog,
          transcript: exportedTranscript,
        };
      }),
      { concurrency: 2 }
    );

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
