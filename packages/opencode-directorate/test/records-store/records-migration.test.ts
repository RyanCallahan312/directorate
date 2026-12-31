import { afterEach, test } from "bun:test";
// Deterministic V2 auto-migrations: retained records at Station boot, directorate.json on settings load.
import assert from "node:assert/strict";

import {
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Path,
  Schema,
} from "effect";
import { systemError } from "effect/PlatformError";

import { platformLayer } from "../../src/composition.ts";
import { LedgerJson } from "../../src/ledger/entry.ts";
import { reviewClaim } from "../../src/platform/claims.ts";
import { migrateRecords, migrationStamp } from "../../src/records/migrate.ts";
import {
  ServerLease,
  writerPermit,
  RecordDiscovery,
  Records,
} from "../../src/records/records.ts";
import { SealJson } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { SettingsStore } from "../../src/settings/settings.ts";
import {
  makeScratchDir,
  readText,
  scopedTest,
  writeText,
} from "../effect-test.ts";
import { expectWarnings, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const legacySeal = await Bun.file(
  new URL("../stored/seal.json", import.meta.url)
).text();

const legacySettings = await Bun.file(
  new URL("../stored/directorate.json", import.meta.url)
).text();

const migratedSettings = await Bun.file(
  new URL("../stored/directorate.expected.json", import.meta.url)
).text();

const currentSeal = await Bun.file(
  new URL("../stored/seal.v2.json", import.meta.url)
).text();

const ledger = await Bun.file(
  new URL("../stored/ledger.json", import.meta.url)
).text();

const LEGACY = SealIdSchema.make(
  Schema.decodeSync(
    Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
  )(legacySeal).id
);

const decodeSeal = Schema.decodeSync(SealJson);
const decodeLedger = Schema.decodeSync(LedgerJson);

const SECOND = SealIdSchema.make("directorate-20260302100000-00bead");
const LATE = "directorate-20260303100000-00face";
const DAMAGED = "directorate-20260304100000-00dead";

const ListDenied = Schema.TaggedStruct("PermissionDenied", {
  method: Schema.String,
  module: Schema.String,
  pathOrDescriptor: Schema.String,
});

const withId = (text: string, id: string) =>
  JSON.stringify({ ...JSON.parse(text), id }, null, 2);

/** The released seal as V2 stores it: its historical value with the literal V2 mode, pretty-printed as Records writes. */
const migratedSeal = (id: string) =>
  JSON.stringify(
    {
      ...Schema.decodeSync(
        Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
      )(legacySeal),
      id,
      mode: "deep-audit",
    },
    null,
    2
  );

const platformAt = Effect.fnUntraced(function* platformAt() {
  const path = yield* Path.Path;
  const dir = yield* makeScratchDir("directorate-migration-");
  const state = path.join(dir, "state");

  const layer = platformLayer.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          DIRECTORATE_SETTINGS: path.join(dir, "global", "directorate.json"),
          DIRECTORATE_STATE_DIR: state,
        })
      )
    )
  );

  return {
    at: (...names: string[]) => path.join(state, ...names),
    dir,
    run: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provide(layer)),
  };
});

test(
  "boot migration and retention leave a claimed seal intact and retry after release",
  scopedTest(function* contestedMaintenance() {
    const { at, run } = yield* platformAt();
    const fs = yield* FileSystem.FileSystem;
    const seal = at(LEGACY, "seal.json");
    yield* writeText(seal, legacySeal);
    const aged = new Date(0);
    yield* fs.utimes(seal, aged, aged);
    yield* fs.utimes(at(LEGACY), aged, aged);

    yield* run(
      Effect.gen(function* claimed() {
        const lease = yield* ServerLease;
        yield* lease.acquire;
        const hold = yield* writerPermit;
        yield* hold(reviewClaim(LEGACY));
        yield* migrateRecords();
        yield* RecordDiscovery.use((store) => store.gc());
        assert.equal(yield* readText(seal), legacySeal);
        assert.equal(yield* fs.exists(at(migrationStamp)), false);
      }).pipe(Effect.scoped, Effect.provide(ServerLease.station))
    );

    yield* run(migrateRecords());
    assert.equal(yield* readText(seal), migratedSeal(LEGACY));
    assert.equal(yield* fs.exists(at(migrationStamp)), true);
  })
);

test(
  "[case:records-boot-migration] boot migrates every retained seal and pending journal once, stamps the root, and Records then reads them",
  scopedTest(function* bootMigration() {
    const { at, run } = yield* platformAt();

    const journal = JSON.stringify({
      ledger,
      seal: withId(legacySeal, SECOND),
    });

    yield* writeText(at(LEGACY, "seal.json"), legacySeal);
    yield* writeText(at(LEGACY, "ledger.json"), ledger);
    yield* writeText(at(SECOND, "seal.json"), withId(currentSeal, SECOND));
    yield* writeText(at(SECOND, "ledger.json"), ledger);
    yield* writeText(at(SECOND, "commit.json"), journal);

    yield* run(migrateRecords());

    assert.equal(
      yield* readText(at(LEGACY, "seal.json")),
      migratedSeal(LEGACY)
    );
    assert.equal(
      yield* readText(at(SECOND, "seal.json")),
      withId(currentSeal, SECOND),
      "a current seal is left byte for byte"
    );
    assert.deepEqual(JSON.parse(yield* readText(at(SECOND, "commit.json"))), {
      ledger,
      seal: migratedSeal(SECOND),
    });
    assert.deepEqual(JSON.parse(yield* readText(at(migrationStamp))), {
      records: 2,
    });

    const opened = yield* run(
      Records.use((records) =>
        Effect.all([records.open(LEGACY), records.open(SECOND)], {
          concurrency: 1,
        })
      )
    );

    assert.deepEqual(
      opened.map(({ ledger: read, seal }) => ({ ledger: read, seal })),
      [
        {
          ledger: decodeLedger(ledger),
          seal: decodeSeal(migratedSeal(LEGACY)),
        },
        {
          ledger: decodeLedger(ledger),
          seal: decodeSeal(migratedSeal(SECOND)),
        },
      ],
      "Records reads the migrated seal, and the pending pair over the stale seal.json"
    );

    // Invariant: a stamped root is never rescanned, so the migration runs once per layout version.
    yield* writeText(at(LATE, "seal.json"), withId(legacySeal, LATE));
    yield* run(migrateRecords());
    assert.equal(
      yield* readText(at(LATE, "seal.json")),
      withId(legacySeal, LATE)
    );
  })
);

test(
  "a record that cannot be read is warned about, leaves the root unstamped, and migrates on the next boot",
  scopedTest(function* retriedMigration() {
    expectWarnings(/could not migrate seal directorate-20260304100000-00dead/u);

    const fs = yield* FileSystem.FileSystem;
    const { at, run } = yield* platformAt();

    yield* writeText(at(LEGACY, "seal.json"), legacySeal);
    yield* fs.makeDirectory(at(DAMAGED, "seal.json"), { recursive: true });

    yield* run(migrateRecords());

    assert.equal(
      yield* readText(at(LEGACY, "seal.json")),
      migratedSeal(LEGACY)
    );
    assert.equal(yield* fs.exists(at(migrationStamp)), false);

    yield* fs.remove(at(DAMAGED), { recursive: true });
    yield* writeText(at(DAMAGED, "seal.json"), withId(legacySeal, DAMAGED));
    yield* run(migrateRecords());

    assert.equal(
      yield* readText(at(DAMAGED, "seal.json")),
      migratedSeal(DAMAGED)
    );
    assert.equal(yield* fs.exists(at(migrationStamp)), true);
  })
);

test(
  "a state root that cannot be listed is warned about, left unstamped, and migrated on the next boot",
  scopedTest(function* unlistableRoot() {
    expectWarnings(
      /could not list the reviews under .+state; the next boot retries/u
    );

    const fs = yield* FileSystem.FileSystem;
    const { at, run } = yield* platformAt();

    yield* writeText(at(LEGACY, "seal.json"), legacySeal);

    const unlistable = FileSystem.FileSystem.of({
      ...fs,
      readDirectory: (path, options) =>
        path === at()
          ? Effect.fail(
              systemError(
                ListDenied.make({
                  method: "readDirectory",
                  module: "FileSystem",
                  pathOrDescriptor: path,
                })
              )
            )
          : fs.readDirectory(path, options),
    });

    yield* run(
      migrateRecords().pipe(
        Effect.provideService(FileSystem.FileSystem, unlistable)
      )
    );

    assert.equal(yield* readText(at(LEGACY, "seal.json")), legacySeal);
    assert.equal(yield* fs.exists(at(migrationStamp)), false);

    yield* run(migrateRecords());

    assert.equal(
      yield* readText(at(LEGACY, "seal.json")),
      migratedSeal(LEGACY)
    );
    assert.equal(yield* fs.exists(at(migrationStamp)), true);
  })
);

test(
  "a malformed pending journal is warned about and leaves the root unstamped until it is repaired",
  scopedTest(function* malformedJournal() {
    expectWarnings(
      /could not migrate seal directorate-20260302100000-00bead; the next boot retries it: Cannot classify .+commit\.json: not a seal and ledger pair/u
    );

    const fs = yield* FileSystem.FileSystem;
    const { at, run } = yield* platformAt();

    yield* writeText(at(SECOND, "seal.json"), withId(currentSeal, SECOND));
    yield* writeText(at(SECOND, "commit.json"), '{"seal":');

    yield* run(migrateRecords());

    assert.equal(yield* readText(at(SECOND, "commit.json")), '{"seal":');
    assert.equal(yield* fs.exists(at(migrationStamp)), false);

    yield* fs.remove(at(SECOND, "commit.json"));
    yield* run(migrateRecords());

    assert.equal(yield* fs.exists(at(migrationStamp)), true);
  })
);

test(
  "a damaged seal.json under a pending journal does not hold the stamp: the journal is authoritative",
  scopedTest(function* damagedSealUnderJournal() {
    const { at, run } = yield* platformAt();

    yield* writeText(at(SECOND, "seal.json"), "{");
    yield* writeText(
      at(SECOND, "commit.json"),
      JSON.stringify({ ledger, seal: withId(currentSeal, SECOND) })
    );

    yield* run(migrateRecords());

    assert.deepEqual(JSON.parse(yield* readText(at(migrationStamp))), {
      records: 2,
    });
  })
);

test(
  "a state root that does not exist yet is left uncreated",
  scopedTest(function* absentRoot() {
    const fs = yield* FileSystem.FileSystem;
    const { at, run } = yield* platformAt();

    yield* run(migrateRecords());
    assert.equal(yield* fs.exists(at()), false);
  })
);

test(
  "[case:settings-load-migration] loading settings rewrites legacy global and project directorate.json to V2, once, and an invalid file is left as it was",
  scopedTest(function* settingsMigration() {
    const path = yield* Path.Path;
    const { dir, run } = yield* platformAt();
    const globalFile = path.join(dir, "global", "directorate.json");
    const project = path.join(dir, "project");
    const projectFile = path.join(project, ".opencode", "directorate.json");

    yield* writeText(globalFile, legacySettings);
    yield* writeText(
      projectFile,
      '{"mode":"full","budget_minutes":{"default":15}}'
    );

    const loaded = yield* run(
      SettingsStore.use((settings) => settings.load(project))
    );

    assert.deepEqual(loaded.global, JSON.parse(migratedSettings));
    assert.deepEqual(loaded.project, {
      budget_minutes: { standard: 15 },
      mode: "deep-audit",
    });
    assert.deepEqual(loaded.effective, {
      ...JSON.parse(migratedSettings),
      budget_minutes: { "deep-audit": 90, standard: 15 },
      mode: "deep-audit",
    });
    assert.equal(yield* readText(globalFile), migratedSettings);
    assert.equal(
      yield* readText(projectFile),
      '{\n  "budget_minutes": {\n    "standard": 15\n  },\n  "mode": "deep-audit"\n}\n'
    );

    const migrated = yield* readText(projectFile);
    yield* run(SettingsStore.use((settings) => settings.load(project)));
    assert.equal(yield* readText(projectFile), migrated, "idempotent");

    const invalid = '{"mode":"full","mdoe":"full"}\n';
    yield* writeText(projectFile, invalid);

    const refused = yield* run(
      SettingsStore.use((settings) => settings.load(project))
    ).pipe(Effect.flip);

    assert.match(refused.message, /is not valid Directorate settings/u);
    assert.equal(yield* readText(projectFile), invalid);
  })
);
