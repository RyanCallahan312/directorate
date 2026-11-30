import assert from "node:assert/strict";
import { test } from "node:test";

import { Arbitrary, Effect, Schema } from "effect";

import { Git } from "../src/platform/git.ts";
import { encodeUtf8 } from "../src/platform/utf8.ts";
import { LiveEntry, Worktree } from "../src/platform/worktree.ts";
import { capturePaths, captureWholeFiles } from "../src/seal/capture-paths.ts";
import { run } from "./review-support.ts";

test("whole-file capture agrees with legacy geometry, hashes, and excluded reads", async () => {
  const input = Schema.Struct({
    changed: Schema.Boolean,
    excluded: Schema.Boolean,
    kind: Schema.Literals(["text", "binary", "deleted", "link", "gitlink"]),
    tracked: Schema.Boolean,
    wide: Schema.Boolean,
  });

  const cases = Arbitrary.schema(Schema.Array(input));

  const verified = await run(
    Effect.gen(function* compareWholeFiles() {
      const git = yield* Git;
      const worktree = yield* Worktree;

      return yield* Arbitrary.checkEffect(
        cases,
        (files) => {
          const paths = new Map(
            files.map((f, i) => [`dir${i}/${f.excluded ? ".env" : "file"}`, f])
          );

          const tracked = [...paths]
            .flatMap(([path, file]) => (file.tracked ? [path] : []))
            .toReversed();

          const untracked = [...paths].flatMap(([path, file]) =>
            file.tracked ? [] : [path]
          );

          const changed = new Set(
            [...paths].flatMap(([path, file]) => (file.changed ? [path] : []))
          );

          const entry = (_repo: string, path: string) => {
            const file = paths.get(path);
            assert.ok(file);
            assert.equal(file.excluded, false);

            if (file.kind === "deleted") {
              return Effect.succeed(LiveEntry.make({ mode: "absent" }));
            }

            const text = file.wide ? "λ\n".repeat(301) : `${path}\n`;
            const content = file.kind === "binary" ? "\0hello" : text;

            return Effect.succeed(
              LiveEntry.make({
                buf: encodeUtf8(content),
                mode:
                  file.kind === "gitlink" || file.kind === "link"
                    ? file.kind
                    : "file",
              })
            );
          };

          return Effect.gen(function* comparesPaths() {
            const old = yield* capturePaths("/test", ["literal"], changed);

            const current = yield* captureWholeFiles(
              "/test",
              ["literal"],
              changed
            );

            assert.deepEqual(current, old);

            return true;
          }).pipe(
            Effect.provideService(Git, {
              ...git,
              run: (repo, args) => {
                assert.equal(repo, "/test");
                assert.deepEqual(args, ["ls-files", "-z", "--", "literal"]);

                return Effect.succeed(`${tracked.join("\0")}\0`);
              },
              untracked: (repo, scope) => {
                assert.equal(repo, "/test");
                assert.deepEqual(scope, ["literal"]);

                return Effect.succeed(untracked);
              },
            }),
            Effect.provideService(Worktree, {
              ...worktree,
              entry,
              present: (_repo, path) =>
                Effect.succeed(paths.get(path)?.kind !== "deleted"),
            })
          );
        },
        { runs: 10_000, seed: "w1-e/whole-file-capture-v1", size: 5 }
      );
    })
  );

  assert.equal(Arbitrary.formatCheckFailure(verified), undefined);
});
