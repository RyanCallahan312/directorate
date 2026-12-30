import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { Schema } from "effect";

import { probeSync } from "../packages/opencode-directorate/test/process.ts";
import { additionalProcessLaunchers } from "./process-launchers.ts";

const requireFromHere = createRequire(import.meta.url);
const strictPlugin = requireFromHere.resolve("@rc312/oxlint-rules/strict");

const killByName =
  /(?:^|[;&|\n(])\s*["']?(?:[\w./-]*\/)?(?:pkill|killall)["']?(?=\s|$)/u;

const killGroup =
  /(?:^|[;&|\n(])\s*(?:[\w./-]*\/)?kill\s+(?:-(?:[1-9]\d*|[A-Z]+)\s+)?(?:--\s+)?["']?(?:-(?=[\d$]|$)|0(?=["'\s;&|)]|$))/u;

const unsafeProcessCommand = (command: string) =>
  killByName.test(command) || killGroup.test(command);

const targets = [
  "packages/opencode-directorate/test/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "tools/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
];

const ptyFixture =
  "packages/opencode-directorate/test/package-fixtures/opencode-pty.py";

const pythonCandidates =
  process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];

const findPython3 = (repoRoot: string) => {
  for (const executable of pythonCandidates) {
    const check = probeSync(
      [executable, "-I", "-c", "import sys; print(sys.version_info[0])"],
      { cwd: repoRoot }
    );

    if (check.exitCode === 0 && check.stdout.trim() === "3") {
      return executable;
    }
  }

  return "python3";
};

interface PreflightTargets {
  readonly files?: readonly string[];
  readonly pty?: string;
}

// Parse the fixture without importing it. Only the Popen handle may signal a child.
const pythonAudit = `
import ast, json, pathlib, sys
source = pathlib.Path(sys.argv[1])
tree = ast.parse(source.read_text(encoding="utf-8"), filename=str(source))
unowned = {"killpg", "getpgid", "getsid", "pkill", "killall"}
strings = []
for node in ast.walk(tree):
    name = getattr(node, "attr", None) or getattr(node, "name", None)
    if isinstance(node, ast.Attribute) and node.attr == "kill":
        receiver = node.value
        if not (isinstance(receiver, ast.Name) and receiver.id == "child"):
            raise ValueError(f"line {node.lineno}: signal only the owned Popen child")
    if (isinstance(node, ast.alias) and node.name == "kill") or name in unowned:
        raise ValueError(f"line {node.lineno}: unowned process control ({name})")
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        strings.append(node.value)
print(json.dumps(strings))
`;

/** Run the production Oxlint rule and audit the inert PTY source before launching tests. */
export const assertProcessSafety = (
  repoRoot: string,
  selection: PreflightTargets = {}
) => {
  const files =
    selection.files ??
    targets
      .flatMap((pattern) => [
        ...new Bun.Glob(pattern).scanSync({ cwd: repoRoot }),
      ])
      .toSorted();

  if (files.length === 0) {
    throw new Error(
      "Process safety preflight found no test or tool files to lint"
    );
  }

  const scratch = mkdtempSync(
    path.join(tmpdir(), "directorate-process-safety-")
  );

  try {
    const config = path.join(scratch, ".oxlintrc.json");
    writeFileSync(
      config,
      JSON.stringify({
        categories: { correctness: "off" },
        jsPlugins: [{ name: "strict", specifier: strictPlugin }],
        rules: {
          "strict/no-manual-test-process-control": [
            "error",
            { additionalLaunchers: additionalProcessLaunchers },
          ],
        },
      })
    );

    const lint = probeSync(
      [
        process.execPath,
        "run",
        "--silent",
        "oxlint",
        "--config",
        config,
        "--disable-nested-config",
        "--no-ignore",
        "--threads=1",
        "--max-warnings=0",
        ...files,
      ],
      { cwd: repoRoot }
    );

    if (lint.exitCode !== 0 || lint.stderr !== "") {
      throw new Error(
        `Process safety preflight failed:\n${lint.stderr}${lint.stdout}`
      );
    }
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }

  const pty = selection.pty ?? ptyFixture;

  const audit = probeSync(
    [findPython3(repoRoot), "-I", "-c", pythonAudit, pty],
    { cwd: repoRoot }
  );

  if (audit.exitCode !== 0 || audit.stderr !== "") {
    throw new Error(
      `${pty}: PTY process safety audit failed:\n${audit.stderr}`
    );
  }

  const strings = Schema.decodeSync(
    Schema.fromJsonString(Schema.Array(Schema.String))
  )(audit.stdout);

  const command = strings.find(unsafeProcessCommand);

  if (command !== undefined) {
    throw new Error(
      `${pty}: use the owned Popen child for PTY teardown: ${command}`
    );
  }
};

if (import.meta.main) {
  assertProcessSafety(process.cwd());
}
