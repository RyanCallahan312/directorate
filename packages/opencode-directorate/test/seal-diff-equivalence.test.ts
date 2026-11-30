import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { Arbitrary, Effect, Result, Schema } from "effect";

import {
  assemble,
  assemblePatch,
  buildPatchRegions,
  buildRegions,
} from "../src/seal/diff.ts";
import { RawDiff, RawDiffAfter } from "../src/seal/raw-diff.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

test("patch geometry preserves region coordinates and exact keys", async () => {
  const sample = Schema.Struct({
    code: Schema.Literals(["A", "C", "D", "M", "R", "X"]),
    extraBody: Schema.Array(
      Schema.Literals([
        "+added",
        "-removed",
        " context",
        "\\ No newline at end of file",
      ])
    ),
    head: Schema.Literals([0, 1, 17]),
    kind: Schema.Literals(["binary", "mode", "modified", "typechange"]),
    oldPath: Schema.optionalKey(Schema.Literals(["old.ts", "old dir/.env"])),
    path: Schema.Literals(["file.ts", ".env", "space name.ts"]),
    split: Schema.Boolean,
  });

  const verified = await runPromise(
    Arbitrary.checkEffect(
      Arbitrary.schema(Schema.Array(sample)),
      (pieces) => {
        const inputs = pieces.map(
          ({ code, extraBody, head, kind, oldPath, path, split }) => {
            const diff = `diff --git a/${path} b/${path}`;

            const body = split
              ? [...Array.from({ length: 400 }, () => "-removed"), ...extraBody]
              : extraBody;

            const lines = [diff, "index old..new 100644"];

            if (kind === "binary") {
              lines.push("GIT binary patch");
            } else if (kind === "mode") {
              lines.push("old mode 100644", "new mode 100755");
            } else {
              lines.push(`@@ -3,6 +${head},5 @@`, ...body);

              if (kind === "typechange") {
                lines.push(diff, "new file mode 120000");
              }

              lines.push("@@ -19,3 +23,4 @@", "-old", "+new", " context");
            }

            return {
              code: kind === "typechange" ? "T" : code,
              lines,
              oldPath,
              path,
            };
          }
        );

        return Effect.gen(function* compareCoordinates() {
          const before = assemble(inputs);
          const after = assemblePatch(inputs);
          assert.deepEqual(after, before);
          const old = yield* buildRegions(before.files, before.text);

          const current = yield* buildPatchRegions(after.files, after.text);

          assert.deepEqual(current, old);

          return true;
        });
      },
      { runs: 10_000, seed: "w1-e/patch-geometry-v1", size: 4 }
    ).pipe(Effect.provide(NodeCrypto.layer))
  );

  assert.equal(Arbitrary.formatCheckFailure(verified), undefined);
});

test("raw-and-patch decoding preserves pieces and failure messages", async () => {
  const record = Schema.Struct({
    code: Schema.Literals(["A", "C100", "M", "R080", "T", "Z", ""]),
    oldPath: Schema.Literals(["old.ts", "old\té.ts", ""]),
    path: Schema.Literals(["new.ts", ".env", "new\nname.ts", ""]),
  });

  const samples = Schema.Struct({
    records: Schema.Array(record),
    sections: Schema.Literals([0, 1, 2, 3, 4, 5]),
    separator: Schema.Boolean,
    suffix: Schema.Literals(["", "\n", "\n\n"]),
  });

  const before = Schema.decodeResult(RawDiff);
  const after = Schema.decodeResult(RawDiffAfter);

  const compareResult = Result.match({
    onFailure: (error: Schema.SchemaError) => error.message,
    onSuccess: (pieces: typeof RawDiff.Type) => JSON.stringify(pieces),
  });

  const verified = await runPromise(
    Arbitrary.checkEffect(
      Arbitrary.schema(samples),
      ({ records, separator, sections, suffix }) => {
        const raw = records.flatMap(({ code, oldPath, path }) => {
          const meta = `:100644 100755 1 2${code ? ` ${code}` : ""}`;

          return /^[RC]/u.test(code) ? [meta, oldPath, path] : [meta, path];
        });

        const patch = Array.from(
          { length: sections },
          (_, index) =>
            `diff --git a/printed b/printed-${index}\n@@ -0,0 +1 @@\n+diff --git a/literal b/literal`
        ).join("\n");

        const text = [...raw, ...(separator ? ["", patch + suffix] : [])].join(
          "\0"
        );

        assert.equal(compareResult(after(text)), compareResult(before(text)));

        return true;
      },
      { runs: 10_000, seed: "w1-e/raw-path-sections-v1", size: 5 }
    )
  );

  assert.equal(Arbitrary.formatCheckFailure(verified), undefined);
});
