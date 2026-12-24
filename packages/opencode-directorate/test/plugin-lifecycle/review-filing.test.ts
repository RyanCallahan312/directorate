import { test } from "bun:test";
import assert from "node:assert/strict";
import path from "node:path";

import { Effect, FileSystem, Layer, Path, Schema } from "effect";
import { badArgument } from "effect/PlatformError";

import { directiveMarker } from "../../src/report/relay-marker.ts";
import { SealJson } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { fakeCommandLayer } from "../cached-git-spawner.ts";
import { scopedTest } from "../effect-test.ts";
import { harness, reload, repo, settled, state } from "../harness.ts";
import { runPromise, testSignal } from "../logs.ts";
import { following, readSealJson } from "../plugin-support.ts";
import { archiveEntries } from "../wire/archive.ts";
import { beginReview } from "./review-commands.ts";

/**
 * Whether `content` hands the Liaison `seal`'s marker and then `directive` verbatim: the reply's wording is pinned in
 * the Directive marker contract (test/contracts.test.ts).
 */
const handsOn = (content: string, seal: string, directive: string) =>
  content.includes(`\n\n${directiveMarker(SealIdSchema.make(seal))}\n\n`) &&
  content.endsWith(`\n\n${directive}`);

test("a report that holds leaves the review open; a later report files it", async () => {
  const { h, seal, stored } = await beginReview();
  const report = stored("report.md");

  await assert.rejects(
    h.call("directorate_report", { seal }),
    /Protocol hold/u
  );
  assert.equal(
    await Bun.file(report).exists(),
    false,
    "a held filing has no saved directive"
  );

  const { content } = await h.call("directorate_report", {
    approach: "Fits.",
    seal,
  });

  const directive = await Bun.file(report).text();
  assert.match(directive, /Directorate Directive/u);
  assert.match(directive, /Fits\./u);
  assert.ok(handsOn(content, seal, directive));

  const shown = await h.call("directorate_report", { seal });
  assert.equal(shown.content, content);
});

test("replacing a review files its abandoned directive", async () => {
  const { h, seal, stored } = await beginReview();

  const replacement = await h.call("directorate_seal", {
    abandon: true,
    mode: "standard",
    target: { kind: "local" },
  });

  assert.notEqual(h.sealOf(replacement.content), seal);
  const directive = await Bun.file(stored("report.md")).text();
  const shown = await h.call("directorate_report", { seal });

  assert.match(directive, /abandoned/iu);
  assert.ok(handsOn(shown.content, seal, directive));
});

test("a report its caller cancels before commit writes nothing, and the review serves the next command", async () => {
  const { commands, dir, h, seal, stored } = await beginReview();
  await h.call("directorate_diff", { seal });
  const before = await Bun.file(stored("seal.json")).text();

  const blocker = commands.holdNextGit();
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, testSignal()]);

  const pending = h.call(
    "directorate_report",
    { seal },
    "directorate_liaison",
    "lead",
    async (effect) => await runPromise(effect, { signal })
  );

  try {
    await Promise.race([
      blocker.entered,
      pending.then(() => assert.fail("report answered before reaching Git")),
    ]);
    cancel.abort();
    await assert.rejects(pending, /interrupt/iu);
    assert.equal(await Bun.file(stored("seal.json")).text(), before);
  } finally {
    blocker.release();
  }

  await Bun.write(path.join(dir, "src/b.ts"), "export const b = 4\n");
  await assert.rejects(
    h.call("directorate_report", { seal }),
    /Containment Drift/u
  );
  const { content } = await h.call("directorate_report", { seal });
  assert.match(content, /Directorate Directive/u);
});

test(
  "a failed seal commit leaves staged filing bytes private until the review reopens and files",
  scopedTest(function* retryFiling() {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    let stopAt: string | undefined;

    const fault = badArgument({
      description: "injected stop at the reported seal commit",
      method: "rename",
      module: "FileSystem",
    });

    const interruptedPublication = Layer.succeed(
      FileSystem.FileSystem,
      FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) =>
          Effect.gen(function* renameForFiling() {
            if (to === stopAt) {
              const text = yield* fs.readFileString(from);

              const next = yield* Schema.decodeEffect(SealJson)(text).pipe(
                Effect.orDie
              );

              if (next.reportedAt !== undefined) {
                stopAt = undefined;

                return yield* fault;
              }
            }

            yield* fs.rename(from, to);

            return yield* Effect.undefined;
          }),
      })
    );

    const commands = fakeCommandLayer("opencode", () => ({ exitCode: 1 }));
    const layer = Layer.merge(commands, interruptedPublication);
    const dir = repo();

    const first = yield* Effect.promise(
      async () =>
        await harness(dir, undefined, runPromise, undefined, undefined, layer)
    );

    const opened = yield* Effect.promise(
      async () =>
        await first.call("directorate_seal", { target: { kind: "local" } })
    );

    const seal = first.sealOf(opened.content);
    const report = paths.join(state, seal, "report.md");

    yield* Effect.promise(
      async () => await first.call("directorate_diff", { seal })
    );
    yield* Effect.promise(
      async () =>
        await first.launch(
          "c1",
          "directorate_auditor",
          `lens: correctness\nseal: ${seal}`,
          "a",
          "running"
        )
    );
    yield* Effect.promise(async () => {
      await settled(undefined, testSignal());
    });
    yield* Effect.promise(async () => {
      await assert.rejects(
        first.call("directorate_report", { seal }),
        /Protocol hold \(Active Personnel\)/u
      );
    });

    stopAt = paths.join(state, seal, "seal.json");
    yield* Effect.promise(async () => {
      await assert.rejects(
        first.call("directorate_report", {
          approach: "Staged attempt.",
          seal,
        }),
        /injected stop at the reported seal commit/u
      );
    });
    const staged = yield* fs.readFileString(report);
    assert.match(staged, /Staged attempt\./u);
    assert.equal((yield* readSealJson(seal)).reportedAt, undefined);

    const reopened = yield* Effect.promise(async () => await reload(first));

    const exportEntries = Effect.gen(function* readExport() {
      const exported = yield* Effect.promise(
        async () =>
          await reopened.call(
            "directorate_export",
            { seal },
            "build",
            "requester"
          )
      );

      const archive = / to (?<archive>.+\.zip)\./u.exec(exported.content)
        ?.groups?.["archive"];

      assert.ok(archive !== undefined && archive !== "", exported.content);

      return yield* Effect.promise(async () => await archiveEntries(archive));
    });

    const open = yield* exportEntries;
    assert.equal(
      open.some((entry) => entry.path === "seal/report.md"),
      false
    );

    const follow = following(testSignal());

    const waiting = reopened.call(
      "directorate_wait",
      { seal },
      undefined,
      undefined,
      follow.run
    );

    yield* Effect.promise(
      async () =>
        await Promise.race([
          follow.started,
          waiting.then(({ content }) => assert.fail(content)),
        ])
    );

    const filed = yield* Effect.promise(
      async () =>
        await reopened.call("directorate_report", {
          approach: "Filed retry.",
          seal,
        })
    );

    const directive = yield* fs.readFileString(report);
    assert.match(directive, /Filed retry\./u);
    assert.notEqual(directive, staged);
    assert.ok((yield* readSealJson(seal)).reportedAt);
    assert.ok(handsOn(filed.content, seal, directive));

    const waited = yield* Effect.promise(async () => await waiting);
    assert.equal(waited.content, filed.content);

    const reread = yield* Effect.promise(
      async () =>
        await reopened.call("directorate_report", {
          approach: "Ignored.",
          seal,
        })
    );

    assert.equal(reread.content, filed.content);

    const entries = yield* exportEntries;

    const directives = entries.filter(
      (entry) => entry.path === "seal/report.md"
    );

    assert.deepEqual(directives, [
      {
        bytes: Buffer.from(directive).toString("base64"),
        path: "seal/report.md",
        type: "File",
      },
    ]);

    yield* fs.remove(report);

    const missing = yield* Effect.promise(
      async () => await reopened.call("directorate_report", { seal })
    );

    assert.ok(
      handsOn(
        missing.content,
        seal,
        `${seal} was reported, but its report file is missing.`
      )
    );
  })
);
