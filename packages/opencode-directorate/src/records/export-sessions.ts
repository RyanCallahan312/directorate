import { Duration, Effect, FileSystem, Path, Result, Schema } from "effect";

import type { SessionId } from "../platform/host-id.ts";
import { command } from "../platform/platform.ts";
import { decodeUtf8 } from "../platform/utf8.ts";

const cliExportDeadline = Duration.minutes(2);
const SESSION_ID = /^ses[\w-]+$/u;

const transcriptId = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      info: Schema.Struct({ id: Schema.String }),
      messages: Schema.Array(Schema.Unknown),
    })
  )
);

const SessionBytesSchema = Schema.Struct({
  bytes: Schema.Uint8Array,
  path: Schema.String,
});

const TranscriptSchema = Schema.TaggedUnion({
  TranscriptAccepted: SessionBytesSchema.fields,
  TranscriptUnavailable: {},
});

const LogSchema = Schema.TaggedUnion({
  LogAccepted: SessionBytesSchema.fields,
  LogUnavailable: {},
});

const transcriptFor = (
  session: SessionId,
  response: Result.Result<Uint8Array, unknown>
) =>
  Result.isSuccess(response) &&
  transcriptId(decodeUtf8(response.success)).valueOrUndefined?.info.id ===
    session
    ? TranscriptSchema.cases.TranscriptAccepted.make({
        bytes: response.success,
        path: `sessions/${session}.json`,
      })
    : TranscriptSchema.cases.TranscriptUnavailable.make({});

const logFor = (
  session: SessionId,
  response: Result.Result<Uint8Array, unknown>
) =>
  Result.isSuccess(response)
    ? LogSchema.cases.LogAccepted.make({
        bytes: response.success,
        path: `sessions/${session}.sse`,
      })
    : LogSchema.cases.LogUnavailable.make({});

const exportSession = Effect.fnUntraced(function* exportSession(
  session: SessionId,
  staging: string
) {
  if (!SESSION_ID.test(session)) {
    return { error: "Invalid OpenCode session ID", id: session };
  }

  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const timeout = Duration.toMillis(cliExportDeadline);

  // shortcut: the plugin context doesn't expose transcript/log reads; use the OpenCode CLI until it does.
  const transcript = yield* command(
    "opencode",
    ["session", "export", session],
    { timeout }
  ).pipe(Effect.result);

  const log = yield* command(
    "opencode",
    ["api", "get", `/api/experimental/session/${session}/log?follow=false`],
    { timeout }
  ).pipe(Effect.result);

  const writeAccepted = ({ bytes, path }: typeof SessionBytesSchema.Type) =>
    fs.writeFile(paths.join(staging, path), bytes).pipe(Effect.as(path));

  const exportedTranscript = yield* TranscriptSchema.match(
    transcriptFor(session, transcript),
    {
      TranscriptAccepted: writeAccepted,
      TranscriptUnavailable: () => Effect.undefined,
    }
  );

  const exportedLog = yield* LogSchema.match(logFor(session, log), {
    LogAccepted: writeAccepted,
    LogUnavailable: () => Effect.undefined,
  });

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
});

export const collectSessionExports = (
  sessions: readonly SessionId[],
  staging: string
) =>
  Effect.forEach(sessions, (session) => exportSession(session, staging), {
    concurrency: 2,
  });
