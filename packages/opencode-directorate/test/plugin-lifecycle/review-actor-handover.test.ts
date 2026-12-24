import { test } from "bun:test";
// Overlapping activations share durable records and contend for the same writer.
import assert from "node:assert/strict";

import { Effect, FileSystem, Path } from "effect";

import { scopedTest } from "../effect-test.ts";
import { fixtureGit } from "../git-fixture.ts";
import { harness, reload, repo, twoLocations } from "../harness.ts";
import { readSealJson } from "../plugin-support.ts";
import { reviewHolder as holderOf } from "../process-claims.ts";

const readReceipts = (seal: string) =>
  readSealJson(seal).pipe(
    Effect.map(
      (stored) => stored.regions.filter((r) => r.ownerRead !== undefined).length
    )
  );

test(
  "a competing activation is refused while the first holds the review; a clean restart reopens it",
  scopedTest(function* writerHandover() {
    const dir = repo();

    const first = yield* Effect.promise(
      async () => await harness(dir, "handover")
    );

    const { content } = yield* Effect.promise(
      async () =>
        await first.call("directorate_seal", {
          target: { kind: "local" },
        })
    );

    const seal = first.sealOf(content);

    yield* Effect.promise(
      async () => await first.call("directorate_diff", { seal })
    );
    const held = yield* Effect.promise(async () => await holderOf(seal));
    assert.ok(held, "the first activation's actor holds the review");

    const second = yield* Effect.promise(
      async () => await harness(dir, "handover")
    );

    yield* Effect.promise(async () => {
      await assert.rejects(
        second.call("directorate_diff", { seal }),
        /is already held by a Directorate writer/u
      );
    });
    const retained = yield* Effect.promise(async () => await holderOf(seal));
    assert.equal(retained?.epoch, held.epoch);
    const receipts = yield* readReceipts(seal);
    assert.ok(receipts > 0);

    const reloaded = yield* Effect.promise(async () => await reload(first));
    yield* Effect.promise(
      async () => await reloaded.call("directorate_diff", { seal })
    );
    const reopened = yield* Effect.promise(async () => await holderOf(seal));
    assert.ok(reopened);
    assert.notEqual(reopened.epoch, held.epoch);
    assert.equal(yield* readReceipts(seal), receipts);
  })
);

test(
  "two linked worktrees sharing the state root can write independent reviews",
  scopedTest(function* independentReviews() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const primary = repo();
    const linked = path.join(primary, "linked");
    fixtureGit(primary, ["worktree", "add", "-q", "--detach", linked]);
    yield* fs.writeFileString(
      path.join(linked, "src/b.ts"),
      "export const b = 9\n"
    );

    const { first, second } = yield* Effect.promise(
      async () => await twoLocations(primary, linked)
    );

    const target = { kind: "local" };

    const [a, b] = yield* Effect.promise(
      async () =>
        await Promise.all([
          first.call("directorate_seal", { target }),
          second.call("directorate_seal", { target }),
        ])
    );

    const aSeal = first.sealOf(a.content);
    const bSeal = second.sealOf(b.content);
    assert.notEqual(aSeal, bSeal);

    const [firstDiff, secondDiff] = yield* Effect.promise(
      async () =>
        await Promise.all([
          first.call("directorate_diff", { seal: aSeal }),
          second.call("directorate_diff", { seal: bSeal }),
        ])
    );

    assert.match(firstDiff.content, /export const b = 2/u);
    assert.match(secondDiff.content, /export const b = 9/u);
    assert.ok((yield* readReceipts(aSeal)) > 0);
    assert.ok((yield* readReceipts(bSeal)) > 0);
  })
);
