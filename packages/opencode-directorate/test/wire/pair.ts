import assert from "node:assert/strict";

import {
  Cause,
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  LogLevel,
  Logger,
  Option,
  Path,
  Result,
  Schema,
} from "effect";
import { badArgument } from "effect/PlatformError";

import {
  LedgerJson,
  migrateRecords,
  migrateSealText,
  platformLayer,
  RecordCommit,
  RecordCreation,
  Records,
  RecordSettlement,
  recordServices,
  ReportReader,
  SealJson,
} from "./bindings.ts";
import type { PairChange } from "./protocol.ts";

const decodeSeal = Schema.decodeSync(SealJson);

/** The id of a stored seal text, read as this revision's storage would after its boot migration. */
const sealIdOf = (text: string) =>
  decodeSeal(Option.getOrElse(migrateSealText(text), () => text)).id;

const decodeLedger = Schema.decodeSync(LedgerJson);
const encodeSeal = Schema.encodeSync(SealJson);
const encodeLedger = Schema.encodeSync(LedgerJson);
export const report = "# Wire filing\n";

export const atState = (root: string) =>
  platformLayer.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: root })
      )
    )
  );

const bytesAt = Effect.fnUntraced(function* bytesAt(directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const read = Effect.fnUntraced(function* read(name: string) {
    const file = path.join(directory, name);

    return (yield* fs.exists(file)) ? yield* fs.readFileString(file) : null;
  });

  return {
    journal: yield* read("commit.json"),
    ledger: yield* read("ledger.json"),
    seal: yield* read("seal.json"),
  };
});

export const reopenPair = async (change: PairChange) =>
  await Effect.runPromise(
    Effect.gen(function* observePair() {
      const records = yield* Records;
      yield* migrateRecords();
      const id = sealIdOf(change.seal);
      const { ledger, seal } = yield* records.open(id);
      const publication = yield* ReportReader;

      return {
        ledger: encodeLedger(ledger),
        report:
          change.stop === "none"
            ? yield* publication.readReport(id)
            : undefined,
        seal: encodeSeal(seal),
      };
    }).pipe(Effect.provide(atState(change.root)))
  );

export const writePair = async (change: PairChange) => {
  const injected = `wire stop ${change.stop}`;
  const unexpected: string[] = [];
  let hit = 0;

  return await Effect.runPromise(
    Effect.gen(function* commitWithFault() {
      const { create } = yield* RecordCreation;
      const { commit } = yield* RecordCommit;
      const { join } = yield* Path.Path;
      const seal = decodeSeal(change.seal);
      const ledger = decodeLedger(change.ledger);
      const source = join(change.root, seal.id);
      yield* create(
        seal.id,
        commit(seal.id, {
          ledger: decodeLedger(change.oldLedger),
          out: undefined,
          seal: decodeSeal(change.oldSeal),
        })
      );

      const real = yield* FileSystem.FileSystem;

      const inject = (method: "rename" | "remove") => {
        hit += 1;

        return Effect.fail(
          badArgument({
            description: injected,
            method,
            module: "FileSystem",
          })
        );
      };

      const files = FileSystem.FileSystem.of({
        ...real,
        remove: (path, options) =>
          change.stop === "journal-remove" &&
          path === join(source, "commit.json") &&
          hit === 0
            ? inject("remove")
            : real.remove(path, options),
        rename: (from, to) =>
          ((change.stop === "journal-rename" &&
            to === join(source, "commit.json")) ||
            (change.stop === "ledger-rename" &&
              to === join(source, "ledger.json")) ||
            (change.stop === "seal-rename" &&
              to === join(source, "seal.json"))) &&
          hit === 0
            ? inject("rename")
            : real.rename(from, to),
      });

      const stopped = yield* RecordCommit.pipe(
        Effect.provide(Layer.fresh(recordServices)),
        Effect.provideService(FileSystem.FileSystem, files)
      );

      const result = yield* stopped
        .commit(seal.id, { ledger, out: undefined, seal })
        .pipe(Effect.result);

      if (change.stop === "none") {
        yield* commit(seal.id, { out: undefined, report, seal });
      }

      assert.deepEqual(
        unexpected,
        [],
        "unrelated diagnostics during wire write"
      );

      return {
        ...(yield* bytesAt(source)),
        hit,
        rejected: Result.isFailure(result),
      };
    }).pipe(
      Effect.provide(
        Layer.merge(
          atState(change.root),
          Logger.layer([
            Logger.make(({ cause, logLevel, message }) => {
              if (!LogLevel.isGreaterThanOrEqualTo(logLevel, "Warn")) {
                return;
              }

              const detail = `${String(message)} ${Cause.pretty(cause)}`;

              if (hit === 0 || !detail.includes(injected)) {
                unexpected.push(detail);
              }
            }),
          ])
        )
      )
    )
  );
};

export const readPair = async (change: PairChange) =>
  await Effect.runPromise(
    Effect.gen(function* readAndRepair() {
      const records = yield* Records;
      const { join } = yield* Path.Path;
      // Invariant: a reader serves records only after its boot migration, as the Station runs it.
      yield* migrateRecords();
      const id = sealIdOf(change.seal);
      const source = join(change.root, id);
      const before = yield* bytesAt(source);
      const { ledger: loadedLedger, seal: record } = yield* records.open(id);
      const seal = encodeSeal(record);
      const ledger = encodeLedger(loadedLedger);

      assert.deepEqual(
        yield* bytesAt(source),
        before,
        "reading a pending pair must not settle it"
      );
      yield* RecordSettlement.use(({ settle }) => settle(id));
      const settled = yield* bytesAt(source);

      if (change.stop === "none") {
        const publication = yield* ReportReader;
        assert.equal(yield* publication.readReport(id), report);
      }

      return { ledger, seal, settled };
    }).pipe(Effect.provide(atState(change.root)))
  );
