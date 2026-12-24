import { afterEach, test } from "bun:test";
// The export ZIP copies the review while ActiveSeal holds it still, and frees it before the slow part: the OpenCode CLI
// calls that collect session traces, and compression.
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import type { Plugin } from "@opencode/plugin/effect";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Result,
  Schema,
  Sink,
} from "effect";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { TestClock } from "effect/testing";

import { platformLayer } from "../../src/composition.ts";
import { Host } from "../../src/platform/platform.ts";
import { ExportFailed, zipRegularFileTree } from "../../src/records/archive.ts";
import { ExportManifest, exportReview } from "../../src/records/export.ts";
import {
  ActiveSeal,
  RecordCommit,
  SealUnavailable,
} from "../../src/records/records.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { fakeCommandLayer } from "../cached-git-spawner.ts";
import { scopedTest } from "../effect-test.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { recordFixture, withRecordFixture } from "../record-fixture.ts";
import { makeScratchDir, makeTestDir } from "../scratch.ts";
import { archiveEntries } from "../wire/archive.ts";

afterEach(verifyLogs);

const { join } = Effect.runSync(Path.Path.pipe(Effect.provide(NodePath.layer)));

const ID = SealIdSchema.make("directorate-20260101000000-abcdef");

// SAFETY: exportReview reads only the host's app version.
const host = fromPartial<Plugin.Context>({
  app: { version: "test" },
});

/** The OpenCode CLI, failing at once; each call is logged as it starts. */
const tracing = (events: string[]) =>
  Layer.effect(
    ChildProcessSpawner,
    ChildProcessSpawner.pipe(
      Effect.map((cli) => ({
        ...cli,
        spawn: (request: Parameters<typeof cli.spawn>[0]) =>
          Effect.sync(() => {
            assert.ok(ChildProcess.isStandardCommand(request));
            events.push(
              [request.command, ...request.args]
                .map((part) => Schema.decodeUnknownSync(Schema.String)(part))
                .join(" ")
            );
          }).pipe(Effect.andThen(cli.spawn(request))),
      }))
    )
  ).pipe(Layer.provide(fakeCommandLayer("opencode", () => ({ exitCode: 1 }))));

/** An ActiveSeal that logs holding and freeing a review around its copy, or refuses to hold it. */
const holding = (events: string[], busy?: string) =>
  ActiveSeal.of({
    active: () => Effect.undefined,
    claimed: () => Effect.succeed(false),
    directory: () => Effect.undefined,
    quiesced: (seal, body) =>
      busy === undefined
        ? Effect.sync(() => events.push("hold")).pipe(
            Effect.andThen(body),
            Effect.ensuring(Effect.sync(() => events.push("free")))
          )
        : Effect.fail(new SealUnavailable({ message: busy, seal })),
  });

const exportPlatform = (dir: string) =>
  platformLayer.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          DIRECTORATE_SETTINGS: join(dir, "directorate.json"),
          DIRECTORATE_STATE_DIR: join(dir, "state"),
        })
      )
    )
  );

const exported = async (events: string[], busy?: string) => {
  const dir = makeTestDir("directorate-export-");

  return await runPromise(
    Effect.gen(function* exporting() {
      const st = yield* recordFixture;
      const files = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const seal = bareSeal({ gen: 0, id: ID, postImage: "worktree" });

      yield* st.create(
        ID,
        st.commit(seal.id, { ledger: emptyLedger, seal, out: undefined })
      );
      yield* files.writeFileString(paths.join(st.root, ID, "diff.patch"), "g0");
      yield* files.makeDirectory(paths.join(st.root, ID, "snapshot"));

      return yield* exportReview(ID).pipe(
        Effect.provide(tracing(events)),
        Effect.provideService(ActiveSeal, holding(events, busy)),
        Effect.provideService(Host, host),
        Effect.result
      );
    }).pipe(Effect.provide(exportPlatform(dir)))
  );
};

test("export frees the review before it collects the transcript and non-following log from the OpenCode CLI", async () => {
  const events: string[] = [];
  const out = await exported(events);

  assert.ok(Result.isSuccess(out));
  assert.match(out.success, /Some review data was unavailable/u);
  // One owner session: a transcript and an event log, each asked of the CLI only after the review was freed.
  assert.deepEqual(events, [
    "hold",
    "free",
    "opencode session export ses_lead",
    "opencode api get /api/experimental/session/ses_lead/log?follow=false",
  ]);
});

test("archive refuses nonregular entries and reports its deadline as an export failure", async () => {
  await runPromise(
    Effect.gen(function* archiveFailures() {
      const files = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const dir = yield* makeScratchDir("directorate-archive-");
      const destination = paths.join(dir, "archive.zip");
      yield* files.writeFileString(paths.join(dir, "regular"), "data");
      yield* files.symlink("regular", paths.join(dir, "linked"));

      const invalid = yield* zipRegularFileTree(dir, destination, [
        "linked",
      ]).pipe(Effect.flip);

      assert.ok(Schema.is(ExportFailed)(invalid));
      assert.equal(invalid.message, "Not a regular export artifact: linked");

      const drained = yield* Deferred.make<true>();

      const pending = yield* zipRegularFileTree(dir, destination, [
        "regular",
      ]).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...files,
            sink: () =>
              Sink.drain.pipe(
                Sink.mapEffect(() =>
                  Deferred.succeed(drained, true).pipe(
                    Effect.andThen(Effect.never)
                  )
                )
              ),
          })
        ),
        Effect.flip,
        Effect.forkChild
      );

      yield* Deferred.await(drained);
      yield* TestClock.adjust("2 minutes");
      const timedOut = yield* Fiber.join(pending);
      assert.ok(Schema.is(ExportFailed)(timedOut));
      assert.equal(
        timedOut.message,
        "Creating the export archive timed out after 2 minutes"
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, TestClock.layer())
      )
    )
  );
});

test("a review that cannot be held still fails the export with ActiveSeal's words, collecting nothing", async () => {
  const events: string[] = [];
  const busy = `${ID} is busy. If all writers have stopped, remove the orphaned lock directory at /x.`;
  const out = await exported(events, busy);

  assert.ok(Result.isFailure(out));
  assert.equal(out.failure.message, busy);
  assert.deepEqual(events, []);
});

test(
  "[case:export-report-publication] export includes report bytes only after the seal commits its Directive",
  scopedTest(function* exportAtPublicationCut() {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const dir = yield* makeScratchDir("directorate-export-report-");
    const state = paths.join(dir, "state");
    const review = paths.join(state, ID);
    const output = paths.join(state, "exports");
    const report = paths.join(review, "report.md");

    const layer = exportPlatform(dir);
    const seal = bareSeal({ id: ID, ownerSession: undefined });

    yield* withRecordFixture((store) =>
      store.create(
        ID,
        store.commit(ID, { ledger: emptyLedger, out: undefined, seal })
      )
    ).pipe(Effect.provide(layer));
    yield* fs.writeFileString(paths.join(review, "diff.patch"), "g0");
    yield* fs.writeFileString(report, "# Uncommitted Directive\n");

    const exportAndRead = Effect.gen(function* readExport() {
      const message = yield* exportReview(ID).pipe(
        Effect.provideService(ActiveSeal, holding([])),
        Effect.provideService(Host, host),
        Effect.provide(layer)
      );

      const archives = yield* fs.readDirectory(output);
      assert.equal(archives.length, 1);
      const [name] = archives;
      assert.ok(name !== undefined && name !== "");
      const archive = paths.join(output, name);

      const entries = yield* Effect.promise(
        async () => await archiveEntries(archive)
      );

      yield* fs.remove(archive);

      const files = new Map(
        entries.map(({ bytes, path }) => [
          path,
          Buffer.from(bytes, "base64").toString("utf-8"),
        ])
      );

      const raw = files.get("manifest.json");
      assert.ok(raw !== undefined && raw !== "");

      const manifest = yield* Schema.decodeEffect(ExportManifest)(raw);

      return { files, manifest, message };
    });

    const open = yield* exportAndRead;
    assert.equal(open.manifest.reported, false);
    assert.equal(
      open.manifest.artifacts.includes("seal/report.md"),
      false,
      "[assert:uncommitted-report-excluded] the open seal's report is absent from the export manifest"
    );
    assert.equal(open.files.has("seal/report.md"), false);
    assert.deepEqual(open.manifest.missingArtifacts, []);
    assert.doesNotMatch(open.message, /Some review data was unavailable/u);

    const committedReport = "# Committed Directive\n";
    yield* RecordCommit.use((store) =>
      store.commit(ID, {
        out: undefined,
        report: committedReport,
        seal: seal.withProtocol({ reportedAt: seal.createdAt }),
      })
    ).pipe(Effect.provide(layer));

    const filed = yield* exportAndRead;
    assert.equal(filed.manifest.reported, true);
    assert.ok(filed.manifest.artifacts.includes("seal/report.md"));
    assert.equal(filed.files.get("seal/report.md"), committedReport);
    assert.deepEqual(filed.manifest.missingArtifacts, []);
    assert.doesNotMatch(filed.message, /Some review data was unavailable/u);

    yield* fs.remove(report);
    const missing = yield* exportAndRead;
    assert.equal(missing.manifest.reported, true);
    assert.equal(missing.manifest.artifacts.includes("seal/report.md"), false);
    assert.equal(missing.files.has("seal/report.md"), false);
    assert.deepEqual(missing.manifest.missingArtifacts, ["report.md"]);
    assert.match(missing.message, /Some review data was unavailable/u);
  })
);
