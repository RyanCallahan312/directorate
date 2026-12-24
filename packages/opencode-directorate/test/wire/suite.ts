import { afterAll, beforeAll, describe, onTestFinished, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import nodePath from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Data, Deferred, Effect, Latch, Schema, Stream } from "effect";
import { Zip } from "effect/encoding";

import { keepsCompatibility } from "../release-pin.ts";
import * as Scratch from "../scratch.ts";
import { archiveEntries, sameArchive, streamedEntries } from "./archive.ts";
import {
  epochs,
  expectedOutput,
  fixture,
  invalidEpochs,
  wireCases,
} from "./cases.ts";
import type { WireDirection } from "./cases.ts";
import { pairStops } from "./protocol.ts";
import type { PairChange, WireCase, WireResult } from "./protocol.ts";
import { withWireRevisions } from "./revisions.ts";
import type { Worker } from "./revisions.ts";

const join = nodePath.join.bind(nodePath);

const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

const json = (text: string | null | undefined) =>
  text === null || text === undefined ? text : parseJson(text);

const directory = (root: string, name: string) => {
  const path = join(root, name);
  mkdirSync(path);

  return path;
};

const index = (results: readonly WireResult[]) => {
  const map = new Map(results.map((entry) => [entry.id, entry]));
  assert.equal(map.size, results.length, "wire response IDs must be unique");

  return (id: string) => {
    const result = map.get(id);
    assert.ok(result, `missing wire response: ${id}`);

    return result;
  };
};

const wireDirection = async (
  writer: Worker,
  reader: Worker,
  root: string,
  direction: WireDirection
) => {
  const { written, sampled } = await writer({
    cases: wireCases,
    directory: directory(root, `${direction}-write`),
    op: "wire",
    sample: true,
  });

  const writerResult = index(written);

  const samplesByFormat = Map.groupBy(sampled, ({ format }) => format);

  // The fixed cases independently register formats, including any the worker omitted.
  const formats = new Set([
    ...wireCases.map(({ format }) => format),
    ...samplesByFormat.keys(),
  ]);

  for (const format of formats) {
    assert.equal(
      samplesByFormat.get(format)?.length ?? 0,
      32,
      `${direction}: generated sample count for ${format}`
    );
  }

  for (const { id } of sampled) {
    assert.equal(
      writerResult(id).rejected,
      undefined,
      `${direction}: writer could not read its generated ${id}`
    );
  }

  const readerExpected = new Map<string, string>();
  const handoff: WireCase[] = [];

  for (const row of wireCases) {
    const { format, id } = row;
    const override = row.directions?.[direction];
    const { expected, rejected } = override?.writer ?? row;

    const writerExpected =
      override?.writer === undefined && expected !== undefined
        ? expectedOutput(direction, format, "writer", expected)
        : expected;

    const result = writerResult(id);

    assert.equal(
      result.rejected,
      rejected,
      `${direction}: expected acceptance of ${id}`
    );
    assert.deepEqual(
      json(result.text),
      json(writerExpected),
      `${direction}: writer JSON value for ${id}`
    );

    if (result.text !== undefined) {
      handoff.push({ format, id, text: result.text });
      readerExpected.set(
        id,
        override?.reader ??
          expectedOutput(direction, format, "reader", result.text)
      );
    }
  }

  for (const { format, id } of sampled) {
    const { text } = writerResult(id);

    if (text !== undefined) {
      handoff.push({ format, id, text });
      readerExpected.set(id, expectedOutput(direction, format, "reader", text));
    }
  }

  const read = await reader({
    cases: handoff,
    directory: directory(root, `${direction}-read`),
    op: "wire",
  });

  const readerResult = index(read.written);

  for (const { id } of handoff) {
    const output = readerResult(id);
    assert.equal(
      output.rejected,
      undefined,
      `${direction}: reader rejected ${id}`
    );
    assert.deepEqual(
      json(output.text),
      json(readerExpected.get(id)),
      `${direction}: reader JSON value for ${id}`
    );
  }
};

const journalDirection = async (
  writer: Worker,
  reader: Worker,
  root: string,
  direction: WireDirection
) => {
  const seal = fixture("seal.json");
  const ledger = fixture("ledger.json");
  const oldSeal = seal.replace('"gen": 2', '"gen": 1');
  const oldLedger = '{\n  "entries": [],\n  "notes": []\n}';
  assert.notEqual(oldSeal, seal);

  const pairs: PairChange[] = pairStops.map((stop) => ({
    ledger,
    oldLedger,
    oldSeal,
    root: join(root, `${direction}-${stop}`),
    seal,
    stop,
  }));

  const writes = await writer({ op: "pair-write", pairs });
  const reads = await reader({ op: "pair-read", pairs });
  // Open fresh Records services after repair; the second open must not rely on the first reader's state.
  const reopened = await reader({ op: "pair-reopen", pairs });

  for (const [i, stop] of pairStops.entries()) {
    const label = `${direction}: ${stop}`;
    const write = writes[i];
    const read = reads[i];
    const again = reopened[i];
    assert.ok(write && read && again, label);
    const beforeCommit = stop === "journal-rename";

    const unapplied =
      stop === "ledger-rename" ||
      stop === "seal-rename" ||
      stop === "journal-remove";

    assert.equal(
      write.hit,
      stop === "none" ? 0 : 1,
      `${label}: fault reached exactly once`
    );
    assert.equal(
      write.rejected,
      beforeCommit,
      `${label}: only failed journal replacement rejects the commit`
    );
    assert.equal(
      write.journal !== null,
      unapplied,
      `${label}: pending journal`
    );

    const committedLedger = expectedOutput(
      direction,
      "ledger",
      "writer",
      beforeCommit ? oldLedger : ledger
    );

    const committedSeal = expectedOutput(
      direction,
      "seal",
      "writer",
      beforeCommit ? oldSeal : seal
    );

    const opened = {
      ledger: json(
        expectedOutput(direction, "ledger", "reader", committedLedger)
      ),
      seal: json(expectedOutput(direction, "seal", "reader", committedSeal)),
    };

    assert.deepEqual(
      { ledger: json(read.ledger), seal: json(read.seal) },
      opened,
      `${label}: opposite reader must see the authoritative pair`
    );

    // Settlement leaves both committed records on disk and retires the journal.
    assert.deepEqual(
      {
        journal: read.settled.journal,
        ledger: json(read.settled.ledger),
        seal: json(read.settled.seal),
      },
      { journal: null, ledger: json(committedLedger), seal: opened.seal },
      `${label}: settlement restores the pair and retires the journal`
    );
    assert.deepEqual(
      { ledger: json(again.ledger), seal: json(again.seal) },
      opened,
      `${label}: second reopen must still see the same pair`
    );
  }
};

const leaseDirection = async (
  writer: Worker,
  reader: Worker,
  root: string,
  direction: string
) => {
  const output = await writer({
    op: "lease-write",
    root: join(root, `${direction}-lease-writer`),
    tokens: epochs,
  });

  assert.equal(output.length, epochs.length);
  const foreignHost = "foreign-wire-fixture.invalid";

  const foreign = (acquiredAt: string, token: string) =>
    `{"acquiredAt":${acquiredAt},"host":${JSON.stringify(foreignHost)},"pid":4242,"token":${JSON.stringify(token)}}`;

  const leaseIdentity = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({ host: Schema.String, token: Schema.String })
    )
  );

  for (const [position, text] of output.entries()) {
    const epoch = epochs[position];
    assert.ok(epoch !== undefined && epoch !== "");
    const { host, token } = leaseIdentity(text);

    assert.deepEqual(
      json(text),
      {
        acquiredAt: epoch === "-0" ? 0 : Number(epoch),
        host,
        pid: 4242,
        token,
      },
      `${direction}: lease value at ${epoch}`
    );
  }

  const texts = [
    ...output,
    foreign("-0", "literal-negative-zero"),
    ...invalidEpochs.map((token) => foreign(token, "invalid")),
  ];

  const accepted = await reader({
    op: "lease-read",
    root: join(root, `${direction}-lease-reader`),
    texts,
  });

  assert.deepEqual(
    accepted,
    [...output.map(() => true), true, ...invalidEpochs.map(() => false)],
    `${direction}: finite lease holder acceptance`
  );
};

const writeZip = async (path: string, entries: readonly Zip.ContentEntry[]) => {
  const chunks = await Effect.runPromise(
    Stream.fromIterable(entries).pipe(
      Stream.pipeThroughChannel(Zip.encode()),
      Stream.runCollect
    )
  );

  writeFileSync(path, Buffer.concat(chunks));
};

test("§4.2 ZIP comparator detects byte changes, missing directories, duplicate paths and missing EOCD", async () => {
  const root = Scratch.makeTestDir("wire-zip-");
  const original = join(root, "original.zip");
  const changed = join(root, "changed.zip");
  const noDirectory = join(root, "no-directory.zip");
  const duplicate = join(root, "duplicate.zip");
  const truncated = join(root, "truncated.zip");
  const differentDirectory = join(root, "different-directory.zip");
  const duplicateDirectory = join(root, "duplicate-directory.zip");
  const empty = Zip.directory("empty");
  const binary = Zip.file("raw.bin", Buffer.from([0xff, 0]));
  await Promise.all([
    writeZip(original, [empty, binary]),
    writeZip(changed, [empty, Zip.file("raw.bin", Buffer.from([0xfe, 0]))]),
    writeZip(noDirectory, [binary]),
    writeZip(duplicate, [empty, binary, binary]),
  ]);
  assert.deepEqual(await archiveEntries(original), [
    { bytes: "", path: "empty/", type: "Directory" },
    { bytes: "/wA=", path: "raw.bin", type: "File" },
  ]);
  await assert.rejects(sameArchive(original, changed), /ZIP entries differ/u);
  await assert.rejects(
    sameArchive(original, noDirectory),
    /ZIP entries differ/u
  );
  await assert.rejects(archiveEntries(duplicate), /duplicate ZIP path/u);
  const intact = readFileSync(original);
  assert.equal(
    intact.subarray(-22).readUInt32LE(0),
    0x06_05_4b_50,
    "fixture has a comment-free EOCD"
  );
  writeFileSync(truncated, intact.subarray(0, -22));
  assert.deepEqual(
    await streamedEntries(truncated),
    await streamedEntries(original),
    "truncation must fool stream-only validation"
  );
  await assert.rejects(
    archiveEntries(truncated),
    /ZIP central directory could not be opened/u
  );

  const centralName = intact.indexOf(
    "raw.bin",
    intact.readUInt32LE(intact.length - 6)
  );

  assert.ok(centralName > 0);
  const renamed = Buffer.from(intact);
  renamed.write("alt.bin", centralName);
  writeFileSync(differentDirectory, renamed);
  await assert.rejects(
    archiveEntries(differentDirectory),
    /central directory disagrees with ZIP stream/u
  );

  const distinct = join(root, "distinct.zip");
  await writeZip(distinct, [binary, Zip.file("alt.bin", Buffer.from([1]))]);
  const duplicateCentral = readFileSync(distinct);

  const secondName = duplicateCentral.indexOf(
    "alt.bin",
    duplicateCentral.readUInt32LE(duplicateCentral.length - 6)
  );

  assert.ok(secondName > 0);
  duplicateCentral.write("raw.bin", secondName);
  writeFileSync(duplicateDirectory, duplicateCentral);
  await assert.rejects(
    archiveEntries(duplicateDirectory),
    /duplicate ZIP path in central directory/u
  );
});

const zipManifest = (value: string) =>
  Zip.file("manifest.json", Buffer.from(value));

test("§4.2 ZIP manifest comparison ignores JSON key order but detects changed values", async () => {
  const root = Scratch.makeTestDir("wire-manifest-");
  const original = join(root, "original.zip");
  const reordered = join(root, "reordered.zip");
  const changed = join(root, "changed.zip");

  await Promise.all([
    writeZip(original, [zipManifest('{"formatVersion":1,"reported":true}')]),
    writeZip(reordered, [zipManifest('{"reported":true,"formatVersion":1}')]),
    writeZip(changed, [zipManifest('{"reported":false,"formatVersion":1}')]),
  ]);
  await sameArchive(original, reordered);
  await assert.rejects(sameArchive(original, changed), /ZIP entries differ/u);
});

const compareExports = async (old: Worker, current: Worker, root: string) => {
  const seal = fixture("seal.json");
  const ledger = fixture("ledger.json");

  const [released, candidate] = await Promise.allSettled([
    old({ ledger, op: "archive", root: join(root, "old-export"), seal }),
    current({ ledger, op: "archive", root: join(root, "new-export"), seal }),
  ]);

  if (released.status === "rejected") {
    throw released.reason;
  }

  if (candidate.status === "rejected") {
    throw candidate.reason;
  }

  const first = released.value;
  const second = candidate.value;

  assert.match(first.message, /Some review data was unavailable/u);
  assert.match(second.message, /Some review data was unavailable/u);
  await sameArchive(first.file, second.file);
  const entries = await archiveEntries(first.file);
  assert.ok(
    entries.some(
      ({ path, type }) =>
        path === "seal/snapshot.g2/empty/" && type === "Directory"
    )
  );
  assert.ok(
    entries.some(
      ({ bytes, path }) =>
        path === "seal/snapshot.g2/raw.bin" && bytes === "/wD+"
    )
  );
  assert.ok(
    entries.some(
      ({ bytes, path }) =>
        path === "sessions/ses_liaison2.sse" && bytes === "/wA="
    )
  );
  assert.ok(entries.some(({ path }) => path === "manifest.json"));
  assert.ok(
    !entries.some(({ path }) => path === "seal/diff.g3.patch"),
    "uncommitted generation must not be exported"
  );
};

const verifyDirection = async (
  writer: Worker,
  reader: Worker,
  root: string,
  direction: WireDirection
) => {
  await wireDirection(writer, reader, root, direction);
  await leaseDirection(writer, reader, root, direction);
  await journalDirection(writer, reader, root, direction);
};

class WireWorkerError extends Data.TaggedError("WireWorkerError")<{
  readonly cause: unknown;
}> {}

export const registerWireSuite = () => {
  const upgrade = keepsCompatibility("upgrade", test);
  const downgrade = keepsCompatibility("downgrade", test);
  const compatibleExport = keepsCompatibility("export", test);

  if (!upgrade && !downgrade && !compatibleExport) {
    return;
  }

  const timeout = 120_000;

  describe("release wire:", () => {
    const workers = Deferred.makeUnsafe<readonly [Worker, Worker]>();
    const release = Latch.makeUnsafe();
    const controller = new AbortController();
    let lifetime: Promise<void> | undefined;

    beforeAll(
      async () => {
        const running = withWireRevisions(
          controller.signal,
          async (old, current) => {
            Deferred.doneUnsafe(workers, Effect.succeed([old, current]));
            await Effect.runPromise(release.await);
            controller.signal.throwIfAborted();
          }
        );

        lifetime = running;
        await Effect.runPromise(
          Effect.raceFirst(
            Deferred.await(workers),
            Effect.tryPromise({
              catch: (cause) => new WireWorkerError({ cause }),
              try: async () => {
                await running;
              },
            })
          )
        );
      },
      { timeout }
    );

    afterAll(
      async () => {
        release.openUnsafe();
        await lifetime;
      },
      { timeout }
    );

    const withWireRoot = async (
      use: (old: Worker, current: Worker, root: string) => Promise<void>
    ) => {
      controller.signal.throwIfAborted();
      const [old, current] = await Effect.runPromise(Deferred.await(workers));
      let finished = false;

      const running = Effect.runPromise(
        Scratch.makeScratchDir("wire-revisions-").pipe(
          Effect.flatMap((root) =>
            Effect.promise(async () => {
              await use(old, current, root);
            })
          ),
          Effect.scoped,
          Effect.provide(NodeFileSystem.layer)
        )
      ).finally(() => {
        finished = true;
      });

      onTestFinished(
        async () => {
          if (!finished) {
            controller.abort(new Error("wire compatibility test timed out"));
            await Promise.allSettled([running]);
          }
        },
        { timeout }
      );

      await running;
    };

    // Requests to each worker share one response stream, even under `bun test --concurrent`.
    if (upgrade) {
      test.serial(
        "upgrade compatibility (released writer → candidate reader)",
        { timeout },
        async () => {
          await withWireRoot(async (old, current, root) => {
            await verifyDirection(old, current, root, "upgrade");
          });
        }
      );
    }

    if (downgrade) {
      test.serial(
        "downgrade compatibility (candidate writer → released reader)",
        { timeout },
        async () => {
          await withWireRoot(async (old, current, root) => {
            await verifyDirection(current, old, root, "downgrade");
          });
        }
      );
    }

    if (compatibleExport) {
      test.serial("export compatibility", { timeout }, async () => {
        await withWireRoot(compareExports);
      });
    }
  });
};
