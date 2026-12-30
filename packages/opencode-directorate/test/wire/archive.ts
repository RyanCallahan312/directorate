import assert from "node:assert/strict";

import { Effect, Schema, Stream } from "effect";
import { Zip } from "effect/encoding";

import { probeSync, runSync } from "../process.ts";

export const streamedEntries = async (file: string) =>
  await Effect.runPromise(
    Stream.make(await Bun.file(file).bytes()).pipe(
      Stream.pipeThroughChannel(Zip.decode()),
      Stream.mapEffect(({ body, header: { path, type } }) =>
        Stream.runCollect(body).pipe(
          Effect.map((chunks) => ({
            bytes: Buffer.concat(chunks).toString("base64"),
            path,
            type,
          }))
        )
      ),
      Stream.runCollect
    )
  );

const unique = (paths: readonly string[], source: string) => {
  assert.equal(
    new Set(paths).size,
    paths.length,
    `duplicate ZIP path in ${source}`
  );
};

export const archiveEntries = async (file: string) => {
  const entries = await streamedEntries(file);
  const paths = entries.map(({ path }) => path);
  unique(paths, "stream");

  // These controlled fixture names have no newlines; the central directory lists directory names with '/'.
  let central: string;

  try {
    const unzip = probeSync(["unzip", "-Z1", file]);

    if (unzip.exitCode === 0) {
      central = unzip.stdout;
    } else if (process.platform === "win32") {
      central = runSync([
        "python",
        "-I",
        "-c",
        "import sys, zipfile; print('\\n'.join(zipfile.ZipFile(sys.argv[1]).namelist()))",
        file,
      ]);
    } else {
      throw new Error(unzip.stderr || `unzip exited with ${unzip.exitCode}`);
    }
  } catch (error) {
    throw new Error("ZIP central directory could not be opened", {
      cause: error,
    });
  }

  const centralPaths = central.replaceAll("\r\n", "\n").trimEnd().split("\n");

  unique(centralPaths, "central directory");
  assert.deepEqual(
    centralPaths.toSorted(),
    paths.toSorted(),
    "central directory disagrees with ZIP stream"
  );

  return entries.toSorted((a, b) => a.path.localeCompare(b.path));
};

const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

const comparableEntries = async (file: string) => {
  const entries = await archiveEntries(file);

  return entries.map(({ bytes, path, type }) => ({
    contents:
      path === "manifest.json"
        ? parseJson(Buffer.from(bytes, "base64").toString("utf-8"))
        : bytes,
    path,
    type,
  }));
};

export const sameArchive = async (first: string, second: string) => {
  assert.deepEqual(
    await comparableEntries(second),
    await comparableEntries(first),
    "ZIP entries differ"
  );
};
