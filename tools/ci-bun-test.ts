import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Bun can exit 0 with skipped tests. Use the machine-readable suite totals.
const passingBunTotals = (junit: string) => {
  const totals = /^<testsuites\b[^\r\n]*>/mu.exec(junit)?.[0] ?? "";
  const tests = /\stests="(?<count>[1-9]\d*)"/u.exec(totals)?.groups?.count;

  const assertions =
    /\sassertions="(?<count>\d+)"/u.exec(totals)?.groups?.count ?? "0";

  const errors =
    /\serrors="(?<count>[^"]*)"/u.exec(totals)?.groups?.count ?? "0";

  if (
    tests !== undefined &&
    /\sfailures="0"/u.test(totals) &&
    /\sskipped="0"/u.test(totals) &&
    errors === "0"
  ) {
    return { assertions, tests };
  }
};

export const allBunTestsPassed = (junit: string) =>
  passingBunTotals(junit) !== undefined;

// shortcut: pinned to Bun's JUnit console format; recheck on Bun upgrades.
export const cleanBunOutput = (
  stdout: string,
  stderr: string,
  { assertions, tests }: NonNullable<ReturnType<typeof passingBunTotals>>
) => {
  const calls = assertions === "0" ? "" : ` ${assertions} expect() calls\n`;
  const noun = tests === "1" ? "test" : "tests";
  const prefix = `\n ${tests} pass\n 0 fail\n${calls}Ran ${tests} ${noun} across `;
  const tail = stderr.slice(prefix.length);

  const banner =
    /^bun test v\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?(?:\+[\da-zA-Z.-]+)? \([\da-fA-F]+\)\n/u;

  const footer =
    /^(?:1 file|(?:[2-9]|[1-9]\d+) files)\. \[\d+(?:\.\d+)?m?s\]\n/u;

  return (
    banner.exec(stdout)?.[0] === stdout &&
    stderr.startsWith(prefix) &&
    footer.exec(tail)?.[0] === tail
  );
};

if (import.meta.main) {
  const scratch = mkdtempSync(path.join(tmpdir(), "directorate-bun-test-"));
  const report = path.join(scratch, "junit.xml");
  // Leave room for failure details in the smoke wrapper's own capture.
  const maxBuffer = 256 * 1024;

  try {
    const result = spawnSync(
      "bun",
      [
        "test",
        "--only-failures",
        "--reporter=junit",
        `--reporter-outfile=${report}`,
        ...process.argv.slice(2),
      ],
      {
        encoding: "utf-8",
        env: {
          ...process.env,
          AGENT: "0",
          FORCE_COLOR: undefined,
          NO_COLOR: "1",
          NODE_TEST_CONTEXT: undefined,
        },
        maxBuffer,
        stdio: ["inherit", "pipe", "pipe"],
      }
    );

    if (result.stdout) {
      process.stdout.write(result.stdout);
    }

    if (result.stderr) {
      process.stderr.write(result.stderr);
    }

    if (result.error) {
      process.stderr.write(`${result.error.stack ?? result.error.message}\n`);
    }

    const size = statSync(report, { throwIfNoEntry: false })?.size ?? 0;

    const junit =
      size > 0 && size <= maxBuffer ? readFileSync(report, "utf-8") : "";

    const totals = passingBunTotals(junit);

    if (result.error || result.status !== 0 || totals === undefined) {
      process.stderr.write(
        "Bun suite failed, skipped tests, or did not report any passing tests.\n"
      );

      const details =
        size > maxBuffer
          ? `Bun JUnit report exceeded ${maxBuffer} bytes.`
          : junit || "No Bun JUnit report.";

      process.stderr.write(`${details}\n`);
      process.exitCode = 1;
    } else if (!cleanBunOutput(result.stdout, result.stderr, totals)) {
      process.stderr.write("Bun emitted unexpected stdout or stderr.\n");
      process.exitCode = 1;
    }
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}
