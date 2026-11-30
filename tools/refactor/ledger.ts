import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import pathUtil from "node:path";
import { fileURLToPath } from "node:url";

import {
  accepts,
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
  tsFile,
  witnessesIn,
} from "./ledger-check.ts";
import type { BaselineRow } from "./ledger-check.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const baseline = "e6e803f37e77c69426cb72983c4c773f323b34c8";
const manifestPath = "refactor/ledger/baseline.json";
const resolutionsRoot = "refactor/ledger/resolutions";

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf-8" });

const readOriginal = (path: string) => ({
  path,
  text: git("show", `${baseline}:${path}`),
});

const originalPaths = (prefix: string) =>
  git("ls-tree", "-rz", "--name-only", baseline, "--", prefix)
    .split("\0")
    .filter(Boolean);

const livePaths = (prefix: string, suffix: RegExp) => {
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

const readLive = (path: string) => {
  const absolute = pathUtil.join(root, path);

  if (!lstatSync(absolute).isFile()) {
    throw new Error(`${path}: expected a regular file`);
  }

  return { path, text: readFileSync(absolute, "utf-8") };
};

const originalWitnesses = () =>
  [
    ...originalPaths(sourceRoot).filter((path) => tsFile.test(path)),
    ...originalPaths(testRoot).filter((path) => tsFile.test(path)),
    architecture,
  ].flatMap((path) => witnessesIn(readOriginal(path)));

const liveWitnessPaths = () => [
  ...livePaths(sourceRoot, tsFile),
  ...livePaths(testRoot, tsFile),
  ...livePaths(docStaging, /\.md$/u),
  ...(existsSync(pathUtil.join(root, architecture)) ? [architecture] : []),
];

const check = (rows: BaselineRow[], complete: boolean) => {
  if (!matchesInventory(readLive(manifestPath).text, baseline, rows)) {
    throw new Error(
      `${manifestPath}: inventory differs from the pinned baseline; restore the missing or modified rows`
    );
  }

  const resolutions = livePaths(resolutionsRoot, /\.json$/u).flatMap((path) =>
    decodeResolutions(readLive(path).text, path)
  );

  const { accepted, errors } = checkResolutions(
    rows,
    resolutions,
    resolutions.length === 0
      ? []
      : liveWitnessPaths().flatMap((path) => witnessesIn(readLive(path))),
    resolutions.length === 0 ? [] : originalWitnesses()
  );

  const current = commentsIn(livePaths(sourceRoot, tsFile).map(readLive));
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
  destination: string,
  path: string,
  name: string,
  line: string | undefined
) => {
  if (!isDestination(destination) || !liveWitnessPaths().includes(path)) {
    throw new Error(
      `not a supported destination or path: ${destination} ${path}`
    );
  }

  const found = witnessesIn(readLive(path)).filter(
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

  console.log(
    JSON.stringify({ digest: witness.digest, name: witness.name }, null, 2)
  );
};

const main = (args: string[]) => {
  const [command, first, second, third, fourth] = args;

  if (command === "--proof" && first && second && third && args.length <= 5) {
    printProof(first, second, third, fourth);

    return;
  }

  const rows = baselineRows(
    commentsIn(
      originalPaths(sourceRoot)
        .filter((path) => tsFile.test(path))
        .map(readOriginal)
    )
  );

  if (command === "--init" && args.length === 1) {
    console.log(JSON.stringify({ baseline, rows }, null, 2));
  } else if (command === "--inspect" && args.length <= 2) {
    inspect(rows, first ?? "");
  } else if (
    command === "--check" &&
    (args.length === 1 || (first === "--complete" && args.length === 2))
  ) {
    check(rows, first === "--complete");
  } else {
    throw new Error(
      "Usage: ledger.ts --init | --inspect [sample|id|path] | --proof <destination> <path> <name> [line] | --check [--complete]"
    );
  }
};

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
