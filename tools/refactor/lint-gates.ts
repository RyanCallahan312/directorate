import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { Project } from "typescript/unstable/sync";

import { decodeOxlintOutput } from "../../packages/opencode-directorate/test/ci/oxlint-output.ts";
import { stateConfigSites } from "../oxlint/directorate/rules/state-config-symbol.ts";
import { sourceRoot as source, tsFile } from "./ledger-check.ts";
import { commentRanges } from "./ledger-source.ts";
import { fileOwner } from "./ownership-rules.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const packageDir = "packages/opencode-directorate";
const config = path.join(root, "tools/oxlint/directorate/observe.json");

export const lintGates = ["G1", "G2", "G6", "G7"] as const;

export type LintGate = (typeof lintGates)[number];

type Counts = Record<LintGate, number>;

const emptyCounts = (): Counts => ({ G1: 0, G2: 0, G6: 0, G7: 0 });

const ruleGates: ReadonlyMap<string, LintGate> = new Map([
  ["directorate(no-comment)", "G1"],
  ["directorate(no-target-outside-machine)", "G2"],
  ["directorate(no-anonymous-table)", "G6"],
  ["directorate(no-raw-time)", "G7"],
]);

export interface LintFinding {
  readonly gate: LintGate;
  readonly line: number;
  readonly column: number;
  readonly offset: number;
  readonly message: string;
}

export interface LintObservation {
  readonly file: string;
  readonly counts: Counts;
  readonly findings: LintFinding[];
}

const tsFiles = (cwd: string) =>
  readdirSync(path.join(cwd, source), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && tsFile.test(entry.name))
    .map((entry) =>
      path
        .relative(cwd, path.join(entry.parentPath, entry.name))
        .split(path.sep)
        .join("/")
    )
    .toSorted();

const disableDirective = /(?:oxlint|eslint)-disable/u;

// Oxlint cannot ignore its native inline suppressions, including suppressions of no-comment itself.
const rejectSuppressions = (cwd: string, file: string) => {
  const text = readFileSync(path.join(cwd, file), "utf-8");

  if (
    disableDirective.test(text) &&
    commentRanges(file, text).some(({ start, end }) =>
      /^[/][/*]\s*(?:oxlint|eslint)-disable\b/u.test(text.slice(start, end))
    )
  ) {
    throw new Error(
      `${file}: remove the inline lint suppression before observing semantic gates.`
    );
  }
};

/** Package-relative paths, including clean files. Does not enforce or update a budget. */
export const observeLintGates = (
  cwd = root,
  project?: Project
): LintObservation[] => {
  const files = tsFiles(cwd);

  assert.ok(
    files.length > 0,
    `No TypeScript sources in ${path.join(cwd, source)}`
  );

  for (const file of files) {
    rejectSuppressions(cwd, file);
  }

  using override = project
    ? mkdtempDisposableSync(path.join(tmpdir(), "directorate-lint-config-"))
    : undefined;

  let lintConfig = config;

  if (project && override) {
    lintConfig = path.join(override.path, "oxlint.json");
    writeFileSync(
      lintConfig,
      JSON.stringify({
        extends: [config],
        settings: {
          directorateStateConfigSites: stateConfigSites(
            project,
            files.map((file) => path.join(cwd, file))
          ),
        },
      })
    );
  }

  const run = spawnSync(
    "bun",
    [
      "run",
      "--silent",
      "oxlint",
      "--config",
      lintConfig,
      "--format",
      "json",
      "--no-ignore",
      "--",
      ...files,
    ],
    { cwd, encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 }
  );

  if (run.error) {
    throw run.error;
  }

  if (
    (run.status !== 0 && run.status !== 1) ||
    run.stderr ||
    !run.stdout.startsWith("{")
  ) {
    throw new Error(
      `Unable to observe lint gates (status ${run.status}): ${run.stderr || run.stdout}`
    );
  }

  const output = decodeOxlintOutput(JSON.parse(run.stdout));

  assert.equal(
    output.number_of_files,
    files.length,
    "Oxlint skipped source files"
  );
  assert.equal(
    run.status === 0,
    output.diagnostics.length === 0,
    "Oxlint status did not match its diagnostics"
  );

  const rows = new Map<string, LintObservation>(
    files.map((file) => [
      file,
      {
        counts: emptyCounts(),
        file: file.slice(packageDir.length + 1),
        findings: [],
      },
    ])
  );

  for (const { code, filename, labels, message } of output.diagnostics) {
    const gate = ruleGates.get(code);
    const row = rows.get(filename);
    const [label] = labels;

    assert.ok(
      gate && row,
      `Unexpected Oxlint diagnostic in ${filename}: ${code}`
    );
    row.counts[gate] += 1;
    row.findings.push({ ...label.span, gate, message });
  }

  for (const { findings } of rows.values()) {
    findings.sort(
      (a, b) =>
        a.line - b.line || a.column - b.column || a.gate.localeCompare(b.gate)
    );
  }

  return [...rows.values()];
};

if (import.meta.main) {
  const observations = observeLintGates();
  const owners = Map.groupBy(observations, ({ file }) => fileOwner(file));

  const counts = [...owners]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([owner, files]) => {
      const total = emptyCounts();

      for (const file of files) {
        for (const gate of lintGates) {
          total[gate] += file.counts[gate];
        }
      }

      return [owner, total];
    });

  process.stdout.write(
    `${JSON.stringify({ counts: Object.fromEntries(counts), observations }, null, 2)}\n`
  );
}
