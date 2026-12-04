import { onTestFinished, test } from "bun:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import { Effect, Schema, Stream } from "effect";
import { Zip } from "effect/encoding";

import { testSignal } from "../logs.ts";
import { archiveEntries, sameArchive, streamedEntries } from "./archive.ts";
import { epochs, fixture, invalidEpochs, wireCases } from "./cases.ts";
import { pairStops } from "./protocol.ts";
import type { PairChange, WireCase, WireResult } from "./protocol.ts";
import { withWireRevisions } from "./revisions.ts";
import type { Worker } from "./revisions.ts";

const { join } = nodePath;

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

const checkWireDirection = (
  written: readonly WireResult[],
  sampled: readonly WireCase[],
  handoff: readonly WireCase[],
  readWritten: readonly WireResult[],
  direction: string
) => {
  const writerResult = index(written);

  assert.equal(
    sampled.length,
    7 * 32,
    `${direction}: generated all registered stored codec cases`
  );

  for (const { id } of sampled) {
    assert.equal(
      writerResult(id).rejected,
      undefined,
      `${direction}: writer could not read its generated ${id}`
    );
  }

  const readerResult = index(readWritten);

  for (const input of handoff) {
    const output = readerResult(input.id);
    assert.equal(
      output.rejected,
      undefined,
      `${direction}: reader rejected ${input.id}`
    );
    assert.deepEqual(
      json(output.text),
      json(input.text),
      `${direction}: reader changed writer's JSON value for ${input.id}`
    );
    assert.deepEqual(
      output.decodedNegativeZeros,
      [],
      `${input.id}: physical JSON must not contain -0`
    );
    assert.deepEqual(
      output.negativeZeros,
      [],
      `${input.id}: writer must not recreate -0 from 0`
    );
  }

  for (const { expected, id, rejected, signedZero = [] } of wireCases) {
    const result = writerResult(id);
    assert.equal(
      result.rejected,
      rejected,
      `${direction}: expected acceptance of ${id}`
    );
    assert.deepEqual(
      json(result.text),
      json(expected),
      `${direction}: writer JSON value for ${id}`
    );
    assert.deepEqual(
      result.decodedNegativeZeros,
      signedZero,
      `${direction}: ${id} raw decoder lost sign of zero`
    );
    assert.deepEqual(
      result.negativeZeros,
      signedZero,
      `${direction}: ${id} raw writer lost sign of zero`
    );
  }
};

const wireHandoff = (
  written: readonly WireResult[],
  sampled: readonly WireCase[]
) => {
  const writerResult = index(written);

  return [...wireCases, ...sampled].flatMap(({ format, id }): WireCase[] => {
    const { text } = writerResult(id);

    return text === undefined ? [] : [{ format, id, text }];
  });
};

const wireBothDirections = async (
  old: Worker,
  current: Worker,
  root: string
) => {
  const [oldWritten, currentWritten] = await Promise.all([
    old({
      cases: wireCases,
      directory: directory(root, "previous-to-candidate-write"),
      op: "wire",
      sample: true,
    }),
    current({
      cases: wireCases,
      directory: directory(root, "candidate-to-previous-write"),
      op: "wire",
      sample: true,
    }),
  ]);

  const oldHandoff = wireHandoff(oldWritten.written, oldWritten.sampled);

  const currentHandoff = wireHandoff(
    currentWritten.written,
    currentWritten.sampled
  );

  const [currentRead, oldRead] = await Promise.all([
    current({
      cases: oldHandoff,
      directory: directory(root, "previous-to-candidate-read"),
      op: "wire",
    }),
    old({
      cases: currentHandoff,
      directory: directory(root, "candidate-to-previous-read"),
      op: "wire",
    }),
  ]);

  checkWireDirection(
    oldWritten.written,
    oldWritten.sampled,
    oldHandoff,
    currentRead.written,
    "previous-to-candidate"
  );
  checkWireDirection(
    currentWritten.written,
    currentWritten.sampled,
    currentHandoff,
    oldRead.written,
    "candidate-to-previous"
  );
};

const journalDirection = async (
  writer: Worker,
  reader: Worker,
  root: string,
  direction: string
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
      write.warnings.length,
      unapplied ? 1 : 0,
      `${label}: apply warning count`
    );

    if (unapplied) {
      const [warning] = write.warnings;
      assert.ok(
        warning?.includes("finishing the pair commit") &&
          warning.includes(`wire stop ${stop}`),
        `${label}: apply warning`
      );
    }

    assert.equal(
      write.journal !== null,
      unapplied,
      `${label}: pending journal`
    );

    const committed = beforeCommit
      ? { ledger: json(oldLedger), seal: json(oldSeal) }
      : { ledger: json(ledger), seal: json(seal) };

    assert.deepEqual(
      { ledger: json(read.ledger), seal: json(read.seal) },
      committed,
      `${label}: opposite reader must see the authoritative pair`
    );
    assert.deepEqual(
      {
        journal: read.settled.journal,
        ledger: json(read.settled.ledger),
        seal: json(read.settled.seal),
      },
      { journal: null, ...committed },
      `${label}: following save restores the pair and retires the journal`
    );
    assert.deepEqual(
      { ledger: json(again.ledger), seal: json(again.seal) },
      committed,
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
    assert.ok(epoch);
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
  const root = mkdtempSync(join(tmpdir(), "wire-zip-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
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
  const root = mkdtempSync(join(tmpdir(), "wire-manifest-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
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

  const [first, second] = await Promise.all([
    old({ ledger, op: "archive", root: join(root, "old-export"), seal }),
    current({ ledger, op: "archive", root: join(root, "new-export"), seal }),
  ]);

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

// v0.2.2 acceptance: upgrade recovers an interrupted released write and reopens the same pair.
// Downgrade lets the released reader consume a candidate write. Both remain supported;
// this dependency-only bump needs no disk migration or backup. See reload-overlap.test.ts for live handoff.
export const registerWireSuite = () =>
  test(
    "release wire: upgrade, downgrade, and export compatibility",
    { timeout: 120_000 },
    async () => {
      const signal = testSignal();
      const root = mkdtempSync(join(tmpdir(), "wire-revisions-"));

      try {
        await withWireRevisions(signal, async (old, current) => {
          await wireBothDirections(old, current, root);
          await leaseDirection(old, current, root, "previous-to-candidate");
          await leaseDirection(current, old, root, "candidate-to-previous");
          await journalDirection(old, current, root, "upgrade");
          await journalDirection(current, old, root, "downgrade");
          await compareExports(old, current, root);
        });
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    }
  );
