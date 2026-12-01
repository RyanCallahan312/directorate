// Port conformance against the live Review bureau: one Review actor per seal behind a Mailroom.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import type { Plugin } from "@opencode/plugin/effect";
import { ConfigProvider, DateTime, Deferred, Effect, Layer } from "effect";

import { platformLayer } from "../src/index.ts";
import { Host } from "../src/platform/platform.ts";
import { Records } from "../src/records/records.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { bureauLayer, ReviewBureau } from "../src/workflow/review/review.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";
import { runPromise, verifyLogs } from "./logs.ts";
import { sessionsPortSuite } from "./sessions-port.ts";

afterEach(verifyLogs);

const reviewLayer = (host: Plugin.Context, stateDir: string) =>
  bureauLayer.pipe(
    Layer.provideMerge(Layer.succeed(Host, host)),
    Layer.provideMerge(platformLayer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: stateDir })
      )
    )
  );

sessionsPortSuite("the Review bureau", reviewLayer);

test("a pre-tripped capture latch answers its caller without publishing a seal", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "directorate-capture-latch-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));

  // SAFETY: the capture attempt uses no host operations.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: root },
  });

  const id = SealIdSchema.make("directorate-20260303090000-abcdef");
  const createdAt = DateTime.makeUnsafe("2026-03-03T09:00:00.000Z");

  const seal = bareSeal({
    createdAt,
    deadline: DateTime.add(createdAt, { minutes: 60 }),
    id,
  });

  await runPromise(
    Effect.gen(function* preTrippedCapture() {
      const bureau = yield* ReviewBureau;
      const store = yield* Records;
      const latch = yield* Deferred.make<true>();
      yield* Deferred.succeed(latch, true);

      const result = yield* bureau
        .capture(
          id,
          Effect.yieldNow.pipe(
            Effect.as({ ledger: emptyLedger, out: "published", seal })
          ),
          latch
        )
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure", "the caller hears cancellation");
      assert.equal(result.failure._tag, "CaptureCancelled");
      assert.equal(existsSync(path.join(store.root, id)), false);
    }).pipe(Effect.provide(reviewLayer(host, root)))
  );
});
