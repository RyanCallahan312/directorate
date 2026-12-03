import { realpathSync } from "node:fs";
import path from "node:path";
import type { TestEvent } from "node:test/reporters";
import { inspect } from "node:util";

import { diagnosticLine } from "../packages/opencode-directorate/test/ci/node-diagnostic.ts";

const packageRoot = realpathSync(
  path.resolve(import.meta.dirname, "../packages/opencode-directorate")
);

const smokes = [
  [
    "smoke-bun.test.ts",
    "the plugin's actors run under Bun: one activation leases, serves a review and a ship, and gives the lease up",
  ],
  [
    "package-contract.test.ts",
    "the built GUI bundle requires only effect and @opencode/plugin/{gui,rpc}",
  ],
  [
    "plugin-settings.test.ts",
    "/directorate-configure in OpenCode Desktop: the built GUI bundle runs the same walk through the session's server",
  ],
] as const;

const summaryLine = (
  counts: Extract<TestEvent, { type: "test:summary" }>["data"]["counts"]
) => {
  const { tests, passed, cancelled, skipped, todo } = counts;
  const failed = tests - passed - cancelled - skipped - todo;

  return `${tests} tests: ${passed} passed, ${failed} failed, ${cancelled} cancelled, ${skipped} skipped, ${todo} todo\n`;
};

const expectedSmokes = () =>
  new Map<string, string>(
    realpathSync(process.cwd()) === packageRoot
      ? smokes.map(([file, name]) => [
          name,
          realpathSync(path.join(packageRoot, "test", file)),
        ])
      : []
  );

export default async function* report(events: AsyncIterable<TestEvent>) {
  const expected = expectedSmokes();
  let clean = false;
  let diagnostics = false;

  for await (const event of events) {
    const line = diagnosticLine(event);

    if (line !== null) {
      diagnostics = true;
      yield line;
    }

    switch (event.type) {
      case "test:pass": {
        const { file, name, skip, todo } = event.data;

        if (skip || todo) {
          yield `SKIP/TODO ${file}: ${name} (${String(skip || todo)})\n`;
        } else if (
          file !== undefined &&
          expected.has(name) &&
          expected.get(name) === realpathSync(file)
        ) {
          expected.delete(name);
          yield `PASS ${name}\n`;
        }

        break;
      }

      case "test:fail": {
        const { file, name, details } = event.data;
        yield `FAIL ${file}: ${name}\n${inspect(details.error)}\n`;
        break;
      }

      case "test:summary": {
        if (event.data.file === undefined) {
          const { counts, success } = event.data;
          clean = success && counts.tests > 0 && counts.passed === counts.tests;
          yield summaryLine(counts);
        }

        break;
      }

      default: {
        break;
      }
    }
  }

  for (const [name, file] of expected) {
    yield `Missing passing smoke: ${file}: ${name}\n`;
  }

  if (!clean || diagnostics || expected.size > 0) {
    process.exitCode = 1;
  }
}
