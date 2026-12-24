import { test } from "bun:test";
import assert from "node:assert/strict";

import {
  Struct,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
} from "effect";

import { Seal, SealJson } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import {
  makeScratchDir,
  runScoped,
  scopedTest,
  writeText,
} from "../effect-test.ts";
import { harness, reload, repo, sealOf, state } from "../harness.ts";
import { onVirtualTime, readSealJson } from "../plugin-support.ts";

const open = async (h: Awaited<ReturnType<typeof harness>>) => {
  const opened = await h.call("directorate_seal", {
    target: { kind: "local" },
  });

  return sealOf(opened.content);
};

test(
  "ledger listing is repository-local",
  scopedTest(function* repositoryLocalLedger() {
    const first = yield* Effect.promise(async () => await harness(repo()));
    const second = yield* Effect.promise(async () => await harness(repo()));
    const own = yield* Effect.promise(async () => await open(first));
    const other = yield* Effect.promise(async () => await open(second));

    const { content } = yield* Effect.promise(
      async () => await first.call("directorate_ledger_list", {})
    );

    assert.ok(content.includes(own));
    assert.ok(!content.includes(other));

    const outsideGit = yield* makeScratchDir("directorate-no-repo-");

    const outside = yield* Effect.promise(
      async () => await harness(outsideGit)
    );

    const empty = yield* Effect.promise(
      async () => await outside.call("directorate_ledger_list", {})
    );

    assert.equal(
      empty.content,
      "No Directorate seals found for this repository."
    );
  })
);

test(
  "ledger listing identifies the latest reported review even with newer open seals",
  scopedTest(function* latestReportedReview() {
    const path = yield* Path.Path;
    const h = yield* Effect.promise(async () => await harness(repo()));
    const baseId = yield* Effect.promise(async () => await open(h));
    const base = yield* readSealJson(baseId);

    const report = (rawId: string, at: string) => {
      const id = SealIdSchema.make(rawId);

      const seal = Seal.make(
        Struct.assign(base, { id, reportedAt: DateTime.makeUnsafe(at) })
      );

      return writeText(
        path.join(state, id, "seal.json"),
        Schema.encodeSync(SealJson)(seal)
      );
    };

    const olderSeal = "directorate-20250101000000-a00001";
    yield* report(olderSeal, "2025-03-02T00:00:00.000Z");
    yield* report(
      "directorate-20250102000000-a00002",
      "2025-03-01T00:00:00.000Z"
    );

    const listed = yield* Effect.promise(
      async () => await h.call("directorate_ledger_list", {})
    );

    assert.ok(
      listed.content.startsWith(
        `Latest reported seal (re-check this one): \`${olderSeal}\``
      )
    );
  })
);

test(
  "the returning Liaison reopens its saved review without double-counting a read; a stranger cannot write it",
  scopedTest(function* returningLiaison() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const h = yield* Effect.promise(async () => await harness(repo()));
    const seal = yield* Effect.promise(async () => await open(h));
    const args = { regions: ["R1"], seal };

    const read = yield* Effect.promise(
      async () => await h.call("directorate_diff", args)
    );

    assert.match(read.content, /coverage 1\/2/u);
    const file = path.join(state, seal, "seal.json");
    const before = yield* fs.readFileString(file);
    const stamp = yield* fs.stat(file);
    const returning = yield* Effect.promise(async () => await reload(h));

    yield* Effect.promise(async () => {
      await assert.rejects(
        returning.call(
          "directorate_coverage",
          {
            disposition: "skipped",
            note: "not mine",
            regions: ["R1"],
            seal,
          },
          "directorate_liaison",
          "stranger"
        ),
        /Only the session that sealed/u
      );
    });

    const stranger = yield* Effect.promise(
      async () =>
        await returning.call(
          "directorate_seal",
          { resume: seal, target: { kind: "local" } },
          "directorate_liaison",
          "stranger"
        )
    );

    assert.notEqual(sealOf(stranger.content), seal);

    const repeated = yield* Effect.promise(
      async () => await returning.call("directorate_diff", args)
    );

    assert.match(repeated.content, /coverage 1\/2/u);
    assert.equal(yield* fs.readFileString(file), before);
    const after = yield* fs.stat(file);
    assert.equal(Option.getOrThrow(after.ino), Option.getOrThrow(stamp.ino));
    assert.equal(
      Option.getOrThrow(after.mtime).getTime(),
      Option.getOrThrow(stamp.mtime).getTime()
    );
    yield* Effect.promise(
      async () => await returning.call("directorate_diff", { seal })
    );
    assert.notEqual(yield* fs.readFileString(file), before);
    assert.equal((yield* readSealJson(seal)).ownerSession, returning.S("lead"));
  })
);

test("an expired review stays discoverable, refuses new work, and can be filed explicitly", async () => {
  await onVirtualTime(async ({ adjust, load }) => {
    const h = await load(repo(), "expired");

    const opened = await h.call("directorate_seal", {
      budget_minutes: 10,
      target: { kind: "local" },
    });

    const seal = sealOf(opened.content);

    await adjust("11 minutes");
    const returning = await reload(h);
    const listed = await returning.call("directorate_ledger_list", {});
    assert.ok(listed.content.includes(seal));
    assert.match(listed.content, /expired/u);
    const expired = await runScoped(readSealJson(seal));
    assert.equal(expired.reportedAt, undefined);
    await assert.rejects(
      returning.call("directorate_diff", { seal }),
      /lockdown/u
    );

    const filed = await returning.call("directorate_report", { seal });
    assert.match(filed.content, /status: \*\*partial\*\*/u);
    const reported = await runScoped(readSealJson(seal));
    assert.ok(reported.reportedAt);
  });
});

test(
  "target drift holds filing once; recheck pins a fresh seal and carries valid coverage",
  scopedTest(function* recheckAfterDrift() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = repo();
    const h = yield* Effect.promise(async () => await harness(dir));
    const seal = yield* Effect.promise(async () => await open(h));
    yield* Effect.promise(
      async () => await h.call("directorate_diff", { seal })
    );
    yield* fs.writeFileString(
      path.join(dir, "src/a.ts"),
      "export const a = 3\n"
    );

    yield* Effect.promise(async () => {
      await assert.rejects(
        h.call("directorate_report", { seal }),
        /Protocol hold \(Containment Drift\)/u
      );
    });

    const filed = yield* Effect.promise(
      async () => await h.call("directorate_report", { seal })
    );

    assert.match(filed.content, /Containment drift/u);
    const prior = yield* readSealJson(seal);
    assert.deepEqual(prior.staleFiles, ["src/a.ts"]);

    const check = yield* Effect.promise(
      async () => await h.call("directorate_seal", { recheck: seal })
    );

    const next = sealOf(check.content);
    assert.notEqual(next, seal);
    const recheck = yield* readSealJson(next);
    assert.equal(recheck.recheckOf, seal);
    assert.match(
      check.content,
      /Changed since the earlier review: src\/a\.ts/u
    );

    const priorUnchanged = prior.regions.filter(
      (region) => region.file === "src/b.ts"
    );

    const carried = recheck.regions.filter(
      (region) => region.file === "src/b.ts"
    );

    assert.ok(priorUnchanged.length > 0);
    assert.deepEqual(
      carried.map((region) => region.ownerRead),
      priorUnchanged.map((region) => region.ownerRead)
    );
    assert.ok(
      recheck.regions.some(
        (region) => region.file === "src/a.ts" && !(region.ownerRead === true)
      )
    );
  })
);
