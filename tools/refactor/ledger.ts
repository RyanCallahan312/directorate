import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import pathUtil from "node:path";
import { fileURLToPath } from "node:url";

import {
  accepts,
  acceptsPath,
  architecture,
  baselineRows,
  checkComments,
  checkResolutions,
  commentsIn,
  decodeResolutions,
  docStaging,
  isDestination,
  location,
  matchesInventory,
  sourceRoot,
  testRoot,
  toolingTests,
  tsFile,
  witnessMode,
  witnessesIn,
} from "./ledger-check.ts";
import type { BaselineRow, File, Proof, Resolution } from "./ledger-check.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
export const baseline = "e6e803f37e77c69426cb72983c4c773f323b34c8";
const manifestPath = "refactor/ledger/baseline.json";
const resolutionsRoot = "refactor/ledger/resolutions";

const originalFiles = (root: string, includeWitnesses: boolean) => {
  const prefixes = includeWitnesses
    ? [sourceRoot, testRoot, architecture, ...toolingTests]
    : [sourceRoot];

  const paths = execFileSync(
    "git",
    ["ls-tree", "-rz", "--name-only", baseline, "--", ...prefixes],
    { cwd: root, encoding: "utf-8" }
  )
    .split("\0")
    .filter((path) => {
      const mode = witnessMode(path);

      return includeWitnesses ? mode !== undefined : mode === "code";
    });

  const blobs = execFileSync("git", ["cat-file", "--batch", "-Z"], {
    cwd: root,
    input: paths.map((path) => `${baseline}:${path}\0`).join(""),
    maxBuffer: 16 * 1024 * 1024,
  });

  let cursor = 0;

  const files = paths.map((path) => {
    const headerEnd = blobs.indexOf(0, cursor);
    const header = blobs.toString("utf-8", cursor, headerEnd);
    const size = /^[a-f0-9]+ blob (?<size>\d+)$/u.exec(header)?.groups?.size;
    const end = headerEnd + 1 + Number(size);

    if (headerEnd === -1 || !size || blobs[end] !== 0) {
      throw new Error(`${baseline}:${path}: invalid git blob (${header})`);
    }

    const text = blobs.toString("utf-8", headerEnd + 1, end);
    cursor = end + 1;

    return { path, text };
  });

  if (cursor !== blobs.length) {
    throw new Error("unexpected data after baseline Git blobs");
  }

  return files;
};

const livePaths = (root: string, prefix: string, suffix: RegExp) => {
  const dir = pathUtil.join(root, prefix);

  if (!existsSync(dir)) {
    return [];
  }

  if (lstatSync(dir).isSymbolicLink()) {
    throw new Error(
      `${prefix}: symlinks are not supported in the comment ledger`
    );
  }

  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .flatMap((entry) => {
      const path = pathUtil.relative(
        root,
        pathUtil.join(entry.parentPath, entry.name)
      );

      if (entry.isSymbolicLink()) {
        throw new Error(
          `${path}: symlinks are not supported in the comment ledger`
        );
      }

      return entry.isFile() && suffix.test(path) ? [path] : [];
    })
    .toSorted();
};

const readLive = (root: string, path: string) => {
  const absolute = pathUtil.join(root, path);

  if (!lstatSync(absolute).isFile()) {
    throw new Error(`${path}: expected a regular file`);
  }

  return { path, text: readFileSync(absolute, "utf-8") };
};

const liveWitnessPaths = (root: string) =>
  [
    ...livePaths(root, sourceRoot, tsFile),
    ...livePaths(root, testRoot, tsFile),
    ...toolingTests.flatMap((prefix) =>
      livePaths(root, prefix, /\.test\.ts$/u)
    ),
    ...livePaths(root, docStaging, /\.md$/u),
    ...(existsSync(pathUtil.join(root, architecture)) ? [architecture] : []),
  ].filter((path) => witnessMode(path));

const check = (
  root: string,
  rows: BaselineRow[],
  files: File[],
  resolutions: Resolution[],
  complete: boolean
) => {
  if (!matchesInventory(readLive(root, manifestPath).text, baseline, rows)) {
    throw new Error(
      `${manifestPath}: inventory differs from the pinned baseline; restore the missing or modified rows`
    );
  }

  const namesIn = (path: string) =>
    new Set(
      resolutions
        .values()
        .filter(({ destination }) => acceptsPath(destination, path))
        .map(({ proof }) => proof.name)
    );

  const findWitnesses = (file: File) => {
    const names = namesIn(file.path);

    return names.size > 0 ? witnessesIn(file, names) : [];
  };

  const { accepted, errors } = checkResolutions(
    rows,
    resolutions,
    resolutions.length === 0
      ? []
      : liveWitnessPaths(root).flatMap((path) =>
          findWitnesses(readLive(root, path))
        ),
    resolutions.length === 0 ? [] : files.flatMap(findWitnesses)
  );

  const current = commentsIn(
    livePaths(root, sourceRoot, tsFile).map((path) => readLive(root, path))
  );

  errors.push(...checkComments(rows, current, accepted));
  const auto = rows.filter((row) => row.auto).length;
  const unresolved = rows.length - auto - accepted.size;

  if (complete && (unresolved > 0 || current.length > 0)) {
    errors.push(
      `${unresolved} unresolved rows and ${current.length} live comments; completion requires zero of both`
    );
  }

  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }

  console.log(
    `${rows.length} baseline blocks: ${unresolved} unresolved, ${accepted.size} resolved, ${auto} auto-cleared; ${current.length} live blocks`
  );
};

const inspect = (rows: BaselineRow[], filter: string) => {
  let selected = rows.filter(
    (row) => location(row).includes(filter) || row.id.startsWith(filter)
  );

  if (filter === "sample") {
    const banners = rows.filter((row) => row.auto === "banner");
    const every = Math.max(1, Math.ceil(banners.length / 6));
    selected = [
      ...banners.filter((_, index) => index % every === 0),
      ...rows.filter((row) => row.auto === "restatement").slice(0, 6),
    ];
  }

  if (selected.length === 0) {
    throw new Error(`no baseline rows matched ${JSON.stringify(filter)}`);
  }

  for (const row of selected) {
    console.log(
      `${row.id} ${location(row)}-${row.endLine} [${row.auto ?? "audit"}]\n${row.text}\n  ${row.anchor}\n`
    );
  }
};

const printProof = (
  root: string,
  destination: string,
  path: string,
  name: string,
  line: string | undefined
) => {
  const paths = liveWitnessPaths(root);

  if (
    !isDestination(destination) ||
    !paths.includes(path) ||
    !acceptsPath(destination, path)
  ) {
    throw new Error(
      `not a supported destination or path: ${destination} ${path}`
    );
  }

  const names = new Set([name]);
  const local = witnessesIn(readLive(root, path), names);

  const found = local.filter(
    (witness) =>
      witness.name === name &&
      accepts(destination, witness) &&
      (!line || String(witness.line) === line)
  );

  const [witness] = found;

  if (found.length !== 1 || !witness) {
    throw new Error(
      `${path}: expected one ${destination} witness named ${JSON.stringify(name)}, found ${found.length}; pass its line if the name is repeated`
    );
  }

  const matches = (candidate: typeof witness) =>
    candidate.name === witness.name &&
    candidate.digest === witness.digest &&
    accepts(destination, candidate);

  if (local.filter(matches).length !== 1) {
    throw new Error(
      `${path}: identical ${destination} witnesses need distinct code or separate files`
    );
  }

  const ambiguous = paths.some(
    (other) =>
      other !== path &&
      acceptsPath(destination, other) &&
      witnessesIn(readLive(root, other), names).some(matches)
  );

  const proof: Proof = { digest: witness.digest, name: witness.name };

  if (ambiguous) {
    proof.path = path;
  }

  console.log(JSON.stringify(proof, null, 2));
};

export const runLedger = (args: string[], root = repository) => {
  const [command, first, second, third, fourth] = args;

  if (command === "--proof" && first && second && third && args.length <= 5) {
    printProof(root, first, second, third, fourth);

    return;
  }

  const resolutions =
    command === "--check"
      ? livePaths(root, resolutionsRoot, /\.json$/u).flatMap((path) =>
          decodeResolutions(readLive(root, path).text, path)
        )
      : [];

  const files = originalFiles(root, resolutions.length > 0);

  const rows = baselineRows(
    commentsIn(files.filter(({ path }) => witnessMode(path) === "code"))
  );

  if (command === "--init" && args.length === 1) {
    console.log(JSON.stringify({ baseline, rows }, null, 2));
  } else if (command === "--inspect" && args.length <= 2) {
    inspect(rows, first ?? "");
  } else if (
    command === "--check" &&
    (args.length === 1 || (first === "--complete" && args.length === 2))
  ) {
    check(root, rows, files, resolutions, first === "--complete");
  } else {
    throw new Error(
      "Usage: ledger.ts --init | --inspect [sample|id|path] | --proof <destination> <path> <name> [line] | --check [--complete]"
    );
  }
};

if (import.meta.main) {
  try {
    runLedger(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
