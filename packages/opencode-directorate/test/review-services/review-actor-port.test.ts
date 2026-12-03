// Port conformance against the live Review bureau: one Review actor per seal behind a Mailroom.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import type { TestContext } from "node:test";

import type { Plugin } from "@opencode/plugin/effect";
import {
  Cause,
  ConfigProvider,
  Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Schema,
} from "effect";

import { platformLayer } from "../../src/composition.ts";
import { LedgerJson } from "../../src/feature/ledger/entry.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { Host, SessionHints } from "../../src/platform/platform.ts";
import { ActiveSeal, Records } from "../../src/records/records.ts";
import { Seal, SealJson } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { ReviewReconciliation } from "../../src/seal/seal.ts";
import { reviewLayer } from "../../src/workflow/review/bureau.ts";
import { ReviewCapture } from "../../src/workflow/review/capture.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { sessionsPortSuite } from "../sessions-port.ts";

afterEach(verifyLogs);

const reviewOver = (host: Plugin.Context, stateDir: string) =>
  reviewLayer.pipe(
    Layer.provideMerge(Layer.succeed(Host, host)),
    Layer.provideMerge(platformLayer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: stateDir })
      )
    )
  );

const callerContext = Context.Service<string>("test/review-authority/caller");

const authorityLayer = (t: TestContext) => {
  const root = mkdtempSync(
    path.join(tmpdir(), "directorate-review-authority-")
  );

  t.after(() => rmSync(root, { force: true, recursive: true }));

  // SAFETY: these Review operations require only the host's location.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: root },
  });

  return reviewOver(host, root);
};

sessionsPortSuite("the Review bureau", reviewOver);

test("quiescence applies the pending journal before the caller body and releases the writer on interruption", async (t) => {
  await runPromise(
    Effect.gen(function* quiescedAuthority() {
      const recovery = yield* ReviewReconciliation;
      const records = yield* Records;
      const active = yield* ActiveSeal;
      const createdAt = yield* DateTime.now;
      const id = SealIdSchema.make("directorate-20260303090000-bcaade");

      const seal = bareSeal({
        createdAt,
        deadline: DateTime.add(createdAt, { minutes: 60 }),
        id,
      });

      const pending = Seal.make({ ...seal, description: "from the journal" });
      const journal = path.join(records.root, id, "commit.json");
      const canonical = path.join(records.root, id, "seal.json");

      yield* records.create(id, records.saveBoth(seal, emptyLedger));
      yield* recovery.hydrateReview(id);

      writeFileSync(
        journal,
        JSON.stringify({
          ledger: yield* Schema.encodeEffect(LedgerJson)(emptyLedger),
          seal: yield* Schema.encodeEffect(SealJson)(pending),
        })
      );

      const observed = yield* Deferred.make<{
        caller: string;
        description: string;
        journal: boolean;
      }>();

      const finalized = yield* Deferred.make<true>();

      const waiting = yield* active
        .quiesced(
          id,
          Effect.gen(function* callerBody() {
            yield* Effect.addFinalizer(() => Deferred.succeed(finalized, true));

            const caller = yield* callerContext;

            const saved = yield* Schema.decodeEffect(SealJson)(
              readFileSync(canonical, "utf-8")
            );

            yield* Deferred.succeed(observed, {
              caller,
              description: saved.description,
              journal: existsSync(journal),
            });

            return yield* Effect.never;
          })
        )
        .pipe(Effect.provideService(callerContext, "caller"), Effect.forkChild);

      const first = yield* Deferred.await(observed);

      yield* Fiber.interrupt(waiting);

      const stopped = yield* Fiber.await(waiting);

      const finalizedBeforeNext = yield* active.quiesced(
        id,
        Deferred.isDone(finalized)
      );

      assert.deepEqual(
        first,
        {
          caller: "caller",
          description: pending.description,
          journal: false,
        },
        "the canonical pair is finished before entering the caller scope"
      );

      assert.ok(
        Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause)
      );
      assert.equal(
        finalizedBeforeNext,
        true,
        "the interrupted scope closes before the next command enters"
      );

      const failure = new Error("body failure");

      assert.equal(
        yield* active.quiesced(id, Effect.fail(failure)).pipe(Effect.flip),
        failure,
        "body failures keep their identity"
      );

      writeFileSync(journal, "not a valid journal");

      const failed = yield* active
        .quiesced(id, Effect.succeed("must not run"))
        .pipe(Effect.flip);

      assert.equal(failed._tag, "SealUnavailable");
      assert.equal(failed.seal, id);
    }).pipe(Effect.provide(authorityLayer(t)), Effect.scoped)
  );
});

test("claimed rereads session hints even when neither a local actor nor a process holder exists", async (t) => {
  await runPromise(
    Effect.gen(function* freshClaims() {
      const active = yield* ActiveSeal;
      const hints = yield* SessionHints;
      const session = SessionIdSchema.make("ses_authority-fresh-claims");
      const id = SealIdSchema.make("directorate-20260303090000-bfcaed");
      const claimed = active.claimed(id);

      assert.equal(yield* claimed, false, "no writer or hint");
      yield* hints.hintSeal(session, id);

      assert.equal(
        yield* claimed,
        true,
        "the same effect observes the newly bound session"
      );
      yield* hints.dropSealHint(session, id);

      assert.equal(
        yield* claimed,
        false,
        "the same effect observes the dropped hint"
      );
    }).pipe(Effect.provide(authorityLayer(t)))
  );
});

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
      const capture = yield* ReviewCapture;
      const store = yield* Records;
      const latch = yield* Deferred.make<true>();
      yield* Deferred.succeed(latch, true);

      const result = yield* capture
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
    }).pipe(Effect.provide(reviewOver(host, root)))
  );
});
