import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import nodePath from "node:path";

import {
  Cause,
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  LogLevel,
  Logger,
  Result,
  Schema,
} from "effect";
import { badArgument } from "effect/PlatformError";

import * as bindings from "./bindings.ts";
import type { PairChange } from "./protocol.ts";

const { join } = nodePath;
const { LedgerJson, platformLayer, Records, SealJson } = bindings;

// The frozen binding only exports Records.
export const RecordWrites = bindings.RecordWrites ?? Records;
const ReportPublication = bindings.ReportPublication ?? Records;

const decodeSeal = Schema.decodeSync(SealJson);
const decodeLedger = Schema.decodeSync(LedgerJson);
const encodeSeal = Schema.encodeSync(SealJson);
const encodeLedger = Schema.encodeSync(LedgerJson);
const report = "# Wire filing\n";

export const atState = (root: string) =>
  platformLayer.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: root })
      )
    )
  );

const bytesAt = (directory: string) => {
  const read = (name: string) => {
    const path = join(directory, name);

    return existsSync(path) ? readFileSync(path, "utf-8") : null;
  };

  return {
    journal: read("commit.json"),
    ledger: read("ledger.json"),
    seal: read("seal.json"),
  };
};

export const reopenPair = (change: PairChange) =>
  Effect.runPromise(
    Effect.gen(function* observePair() {
      const records = yield* Records;
      const { id } = decodeSeal(change.seal);
      const { ledger, seal } = yield* records.open(id);

      return {
        ledger: encodeLedger(ledger),
        seal: encodeSeal(seal),
      };
    }).pipe(Effect.provide(atState(change.root)))
  );

export const writePair = (change: PairChange) => {
  const injected = `wire stop ${change.stop}`;
  const unexpected: string[] = [];
  let hit = 0;

  return Effect.runPromise(
    Effect.gen(function* commitWithFault() {
      const records = yield* Records;
      const writes = yield* RecordWrites;
      const seal = decodeSeal(change.seal);
      const ledger = decodeLedger(change.ledger);
      const source = join(change.root, seal.id);
      yield* records.create(
        seal.id,
        writes.saveBoth(
          decodeSeal(change.oldSeal),
          decodeLedger(change.oldLedger)
        )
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

      const stopped = yield* Records.pipe(
        Effect.provide(Layer.fresh(Records.layer)),
        Effect.provideService(FileSystem.FileSystem, files)
      );

      const result = yield* stopped
        .commit(seal.id, { ledger, out: undefined, seal })
        .pipe(Effect.result);

      if (change.stop === "none") {
        const publication = yield* ReportPublication;
        yield* publication.publish(seal, report);
      }

      assert.deepEqual(
        unexpected,
        [],
        "unrelated diagnostics during wire write"
      );

      return {
        ...bytesAt(source),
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

export const readPair = (change: PairChange) =>
  Effect.runPromise(
    Effect.gen(function* readAndRepair() {
      const records = yield* Records;
      const writes = yield* RecordWrites;
      const { id } = decodeSeal(change.seal);
      const source = join(change.root, id);
      const before = bytesAt(source);
      const { ledger: loadedLedger, seal: record } = yield* records.open(id);
      const seal = encodeSeal(record);
      const ledger = encodeLedger(loadedLedger);

      assert.deepEqual(
        bytesAt(source),
        before,
        "reading a pending pair must not settle it"
      );
      yield* writes.save(record);
      const settled = bytesAt(source);

      if (change.stop === "none") {
        const marker = join(source, "epilogue.owed");
        assert.equal(readFileSync(join(source, "report.md"), "utf-8"), report);
        assert.equal(readFileSync(marker).length, 0);
        const publication = yield* ReportPublication;
        assert.deepEqual(yield* publication.owedEpilogues, [id]);
        yield* publication.epilogueDone(id);
        assert.equal(existsSync(marker), false);
      }

      return { ledger, seal, settled };
    }).pipe(Effect.provide(atState(change.root)))
  );
