import { test } from "bun:test";
// Records lookups that never decode more than they must: a missing seal is none, and a damaged one is none but logged.
import assert from "node:assert/strict";

import {
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Path,
  Schema,
} from "effect";
import { badArgument } from "effect/PlatformError";

import {
  RecordDamaged,
  SealNotFound,
} from "../../src/records/record-errors.ts";
import {
  RecordDiscovery,
  Records,
  StateRoot,
} from "../../src/records/records.ts";
import { sealIdOf } from "../../src/records/repository.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import type { SealId } from "../../src/seal/seal-id.ts";
import { makeScratchDir, scopedTest, writeText } from "../effect-test.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { recordFixture, withRecordFixture } from "../record-fixture.ts";

const GOOD = SealIdSchema.make("directorate-20260101000000-abcdef");
const DAMAGED = SealIdSchema.make("directorate-20260102000000-abcdef");

const ids = (seals: readonly { readonly id: SealId }[]) =>
  seals.map(({ id }) => id);

/** Records stored under a fresh temporary directory, and the warnings its runs log. */
const fresh = Effect.gen(function* freshRecords() {
  const { join } = yield* Path.Path;
  const dir = yield* makeScratchDir("directorate-find-");
  const state = join(dir, "state");
  const warnings: string[] = [];

  const capture = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") {
      warnings.push(JSON.stringify(message));
    }
  });

  const layer = Records.services.pipe(
    Layer.provide(Layer.succeed(StateRoot, state))
  );

  return {
    withRecords: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provide(Layer.merge(layer, Logger.layer([capture])))),
    state,
    warnings,
  };
});

test(
  "malformed seal IDs have caller-specific hints and a valid missing ID names the searched root",
  scopedTest(function* sealIdHints() {
    const { withRecords, state, warnings } = yield* fresh;
    const bad = "not-a-seal";
    const door = yield* sealIdOf(bad, "door").pipe(Effect.flip);
    const lookup = yield* sealIdOf(bad, "lookup").pipe(Effect.flip);

    const missing = yield* withRecords(
      Records.use((st) => st.load(GOOD).pipe(Effect.flip))
    );

    assert.equal(yield* sealIdOf(GOOD, "door"), GOOD);
    assert.ok(Schema.is(SealNotFound)(door));
    assert.equal(door.id, bad);
    assert.equal(door.root, undefined);
    assert.equal(door.hint, "Call directorate_seal first.");
    assert.equal(door.message, `Unknown seal id "${bad}". ${door.hint}`);
    assert.ok(Schema.is(SealNotFound)(lookup));
    assert.equal(lookup.id, bad);
    assert.equal(lookup.root, undefined);
    assert.equal(
      lookup.hint,
      "Call directorate_seal first, or directorate_ledger_list with no seal to list recent seals."
    );
    assert.equal(lookup.message, `Unknown seal id "${bad}". ${lookup.hint}`);
    assert.ok(Schema.is(SealNotFound)(missing));
    assert.equal(missing.id, GOOD);
    assert.equal(missing.root, state);
    assert.equal(missing.hint, undefined);
    assert.equal(missing.message, `Seal ${GOOD} not found under ${state}.`);
    assert.deepEqual(warnings, []);
  })
);

test(
  "required absence, malformed data and an unreadable record keep distinct damage details",
  scopedTest(function* ledgerDamageDetails() {
    const { withRecords, state } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const seal = bareSeal({ gen: 0, id: GOOD, postImage: "worktree" });
    const ledger = join(state, GOOD, "ledger.json");

    const loadLedger = (required: boolean) =>
      withRecords(
        Records.use((st) => st.loadLedger(GOOD, { required }).pipe(Effect.flip))
      );

    yield* withRecords(
      withRecordFixture((st) =>
        st.create(GOOD, st.commit(seal.id, { seal, out: undefined }))
      )
    );
    assert.deepEqual(
      yield* withRecords(Records.use((st) => st.loadLedger(GOOD))),
      emptyLedger
    );

    const missing = yield* loadLedger(true);
    assert.ok(Schema.is(RecordDamaged)(missing));
    assert.equal(missing.id, GOOD);
    assert.equal(missing.what, `The ledger for ${GOOD} is missing.`);
    assert.equal(missing.detail, undefined);
    assert.equal(missing.message, missing.what);

    yield* writeText(ledger, "{ not json");
    const malformed = yield* loadLedger(false);
    assert.ok(Schema.is(RecordDamaged)(malformed));
    assert.equal(malformed.id, GOOD);
    assert.equal(
      malformed.what,
      `Ledger for ${GOOD} is damaged; refusing to treat it as empty`
    );
    assert.ok(Boolean(malformed.detail));
    assert.equal(malformed.message, `${malformed.what}: ${malformed.detail}`);

    yield* fs.remove(ledger);
    yield* fs.makeDirectory(ledger);
    const unreadable = yield* loadLedger(false);
    assert.ok(Schema.is(RecordDamaged)(unreadable));
    assert.equal(unreadable.id, GOOD);
    assert.equal(unreadable.what, `Cannot read ledger for ${GOOD}`);
    assert.ok(Boolean(unreadable.detail));
    assert.equal(
      unreadable.message,
      `${unreadable.what}: ${unreadable.detail}`
    );
  })
);

test(
  "find reads a missing seal as none, without a warning",
  scopedTest(function* missingSeal() {
    const { withRecords, warnings } = yield* fresh;

    const found = yield* withRecords(Records.use((st) => st.find(GOOD)));

    assert.equal(found, undefined);
    assert.deepEqual(warnings, []);
  })
);

test(
  "discovery orders newest first, filters repository before limit, and quietly skips unusable open records",
  scopedTest(function* discoverSeals() {
    const { withRecords, state, warnings } = yield* fresh;
    const reported = SealIdSchema.make("directorate-20260105000000-abcdef");
    const foreign = SealIdSchema.make("directorate-20260104000000-abcdef");
    const newer = SealIdSchema.make("directorate-20260103000000-abcdef");
    const missing = SealIdSchema.make("directorate-20260106000000-abcdef");
    const unreadable = SealIdSchema.make("directorate-20260107000000-abcdef");
    yield* withRecords(
      Effect.gen(function* discoveryRules() {
        const store = yield* recordFixture;
        const discovery = yield* RecordDiscovery;
        const paths = yield* Path.Path;
        const real = yield* FileSystem.FileSystem;

        for (const seal of [
          bareSeal({ id: newer }),
          bareSeal({ id: GOOD }),
          bareSeal({ id: foreign, repo: "/foreign" }),
          bareSeal({ id: reported, reportedAt: DateTime.makeUnsafe(0) }),
          bareSeal({ id: unreadable }),
        ]) {
          yield* store.create(
            seal.id,
            store.commit(seal.id, { seal, out: undefined })
          );
        }

        assert.deepEqual(ids(yield* discovery.list()), [
          unreadable,
          reported,
          foreign,
          newer,
          GOOD,
        ]);
        assert.deepEqual(
          ids(yield* discovery.list({ limit: 1, repo: "/foreign" })),
          [foreign]
        );
        assert.deepEqual(
          ids(yield* discovery.list({ limit: 0, repo: "/test" })),
          [unreadable, reported, newer, GOOD]
        );

        yield* real.makeDirectory(paths.join(state, missing));
        yield* real.makeDirectory(paths.join(state, DAMAGED));
        yield* real.writeFileString(
          paths.join(state, DAMAGED, "seal.json"),
          "{ not json"
        );
        const reads: string[] = [];

        const injected = FileSystem.FileSystem.of({
          ...real,
          readFileString: (file, encoding) =>
            Effect.suspend(() => {
              reads.push(file);

              return file === paths.join(state, unreadable, "seal.json")
                ? Effect.fail(
                    badArgument({
                      description: "unreadable seal",
                      method: "readFileString",
                      module: "FileSystem",
                    })
                  )
                : real.readFileString(file, encoding);
            }),
        });

        yield* Effect.gen(function* reopened() {
          const scan = yield* RecordDiscovery;
          const skip = new Set([unreadable, missing, DAMAGED]);
          assert.deepEqual(ids(yield* scan.listWithout(skip)), [
            reported,
            foreign,
            newer,
            GOOD,
          ]);
          assert.ok(
            [...skip].every((id) => reads.every((file) => !file.includes(id)))
          );
          reads.length = 0;

          const inspected: SealId[] = [];

          const open = yield* scan.openSeals((seal) => {
            inspected.push(seal.id);

            return seal.repo === "/test";
          });

          assert.deepEqual(ids(open), [newer, GOOD]);
          assert.deepEqual(inspected, [foreign, newer, GOOD]);
          assert.ok(
            [...skip].every((id) =>
              reads.includes(paths.join(state, id, "seal.json"))
            )
          );
        }).pipe(
          Effect.provide(Layer.fresh(Records.services)),
          Effect.provideService(FileSystem.FileSystem, injected),
          Effect.provideService(StateRoot, state)
        );
      })
    );

    assert.deepEqual(warnings, []);
  })
);

test(
  "find reads a damaged seal as none and warns; lists skip it",
  scopedTest(function* damagedSeal() {
    const { withRecords, state, warnings } = yield* fresh;

    const out = yield* withRecords(
      Effect.gen(function* damaged() {
        const st = yield* recordFixture;
        const files = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;
        yield* st.create(
          GOOD,
          st.commit(GOOD, {
            ledger: emptyLedger,
            seal: bareSeal({ gen: 0, id: GOOD, postImage: "worktree" }),
            out: undefined,
          })
        );
        yield* files.makeDirectory(paths.join(state, DAMAGED));
        yield* files.writeFileString(
          paths.join(state, DAMAGED, "seal.json"),
          "{ not json"
        );
        const discovery = yield* RecordDiscovery;

        return {
          found: yield* st.find(DAMAGED),
          good: (yield* st.find(GOOD))?.id,
          list: (yield* discovery.list()).map((s) => s.id),
          without: (yield* discovery.listWithout(new Set())).map((s) => s.id),
        };
      })
    );

    assert.deepEqual(out, {
      found: undefined,
      good: GOOD,
      list: [GOOD],
      without: [GOOD],
    });
    assert.ok(
      warnings.some((w) => w.includes(DAMAGED) && w.includes("is damaged")),
      `expected a warning naming ${DAMAGED}: ${warnings.join("\n")}`
    );
  })
);
