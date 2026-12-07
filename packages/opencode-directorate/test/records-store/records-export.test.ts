import { afterEach, test } from "bun:test";
// The export ZIP copies the review while ActiveSeal holds it still, and frees it before the slow part: the OpenCode CLI
// calls that collect session traces, and compression.
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import type { Plugin } from "@opencode/plugin/effect";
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
import { exportReview } from "../../src/records/export.ts";
import {
  ActiveSeal,
  Records,
  SealUnavailable,
} from "../../src/records/records.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { fakeCommandLayer } from "../cached-git-spawner.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { makeScratchDir, makeTestDir } from "../scratch.ts";

afterEach(verifyLogs);

const { join } = Effect.runSync(Path.Path.pipe(Effect.provide(NodePath.layer)));

const ID = SealIdSchema.make("directorate-20260101000000-abcdef");

// SAFETY: exportReview reads only the host's app version.
const host = Object.assign(Object.create(null) as Plugin.Context, {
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
            events.push([request.command, ...request.args].join(" "));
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

const exported = (events: string[], busy?: string) => {
  const dir = makeTestDir("directorate-export-");

  const layer = platformLayer.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          DIRECTORATE_SETTINGS: join(dir, "directorate.json"),
          DIRECTORATE_STATE_DIR: join(dir, "state"),
        })
      )
    )
  );

  return runPromise(
    Effect.gen(function* exporting() {
      const st = yield* Records;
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
    }).pipe(Effect.provide(layer))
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

test("archive refuses nonregular entries and reports its deadline as an export failure", () =>
  runPromise(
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
  ));

test("a review that cannot be held still fails the export with ActiveSeal's words, collecting nothing", async () => {
  const events: string[] = [];
  const busy = `${ID} is busy. If all writers have stopped, remove the orphaned lock directory at /x.`;
  const out = await exported(events, busy);

  assert.ok(Result.isFailure(out));
  assert.equal(out.failure.message, busy);
  assert.deepEqual(events, []);
});
