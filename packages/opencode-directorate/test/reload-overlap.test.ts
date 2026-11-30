import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { Predicate } from "effect";

import { withRevision } from "./wire/revision.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const candidatePackageRoot = fileURLToPath(new URL("../", import.meta.url));
const candidate = new URL("../src/index.ts", import.meta.url);
const worker = fileURLToPath(new URL("overlap/run.ts", import.meta.url));

const reference = () => {
  const ref = process.env.DIRECTORATE_OVERLAP_REFERENCE ?? "refs/tags/v0.2.0";
  assert.ok(
    ref === "refs/tags/v0.2.0" || ref === "refs/tags/sem-base",
    "overlap runs against the previous release, or sem-base for admission"
  );

  return ref;
};

for (const order of ["reference first", "candidate first"] as const) {
  test(
    `mixed-revision reload: ${order}`,
    { timeout: 30_000 },
    async ({ signal }) => {
      await withRevision(
        {
          candidatePackageRoot,
          mode: "overlap",
          ref: reference(),
          repoRoot,
          signal,
        },
        async ({ entry }) => {
          const [first, second] =
            order === "reference first"
              ? [entry, candidate]
              : [candidate, entry];

          const env = { ...process.env };
          Reflect.deleteProperty(env, "NODE_TEST_CONTEXT");

          const { stdout, stderr } = await promisify(execFile)(
            process.execPath,
            [worker, first.href, second.href],
            { env, signal }
          ).catch((error) => {
            if (
              error instanceof Error &&
              "stdout" in error &&
              Predicate.isString(error.stdout)
            ) {
              throw new Error(error.stdout || error.message, { cause: error });
            }

            throw error;
          });

          assert.equal(stderr, "", "overlap worker diagnostics");
          assert.match(
            stdout,
            /(?:ℹ|#) pass 1\b/u,
            "the worker completed its check"
          );
        }
      );
    }
  );
}
