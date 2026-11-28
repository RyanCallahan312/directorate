// The export ZIP copies the review while ActiveSeal holds it still, and frees it before the slow part: the OpenCode CLI
// calls that collect session traces, and compression.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, test } from "node:test";

import type { Plugin } from "@opencode/plugin/effect";
import { ConfigProvider, Effect, Layer, Result } from "effect";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { platformLayer } from "../src/index.ts";
import { Host } from "../src/platform/platform.ts";
import { exportReview } from "../src/records/export.ts";
import {
  ActiveSeal,
  Records,
  SealUnavailable,
} from "../src/records/records.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { bareSeal, commandFixture, emptyLedger } from "./fixtures.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const { join } = nodePath;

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
          Effect.sync(() => events.push("trace")).pipe(
            Effect.andThen(cli.spawn(request))
          ),
      }))
    )
  ).pipe(Layer.provide(commandFixture("opencode", "process.exit(1)")));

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
  const dir = fs.mkdtempSync(join(tmpdir(), "directorate-export-"));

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
      const seal = bareSeal({ gen: 0, id: ID, postImage: "worktree" });

      yield* st.create(ID, st.saveBoth(seal, emptyLedger));
      fs.writeFileSync(join(st.root, ID, "diff.patch"), "g0");
      fs.mkdirSync(join(st.root, ID, "snapshot"));

      return yield* exportReview(ID).pipe(
        Effect.provide(tracing(events)),
        Effect.provideService(ActiveSeal, holding(events, busy)),
        Effect.provideService(Host, host),
        Effect.result
      );
    }).pipe(Effect.provide(layer))
  );
};

test("export frees the review before it collects session traces", async () => {
  const events: string[] = [];
  const out = await exported(events);

  assert.ok(Result.isSuccess(out));
  assert.match(out.success, /Some review data was unavailable/u);
  // One owner session: a transcript and an event log, each asked of the CLI only after the review was freed.
  assert.deepEqual(events, ["hold", "free", "trace", "trace"]);
});

test("a review that cannot be held still fails the export with ActiveSeal's words, collecting nothing", async () => {
  const events: string[] = [];
  const busy = `${ID} is busy. If all writers have stopped, remove the orphaned lock directory at /x.`;
  const out = await exported(events, busy);

  assert.ok(Result.isFailure(out));
  assert.equal(out.failure.message, busy);
  assert.deepEqual(events, []);
});
