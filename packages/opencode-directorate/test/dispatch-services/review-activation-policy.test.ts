import { test } from "bun:test";
import assert from "node:assert/strict";

import { Exit, Scope } from "effect";

import { harness, reload, repo, sealOf, settled } from "../harness.ts";
import type { Harness } from "../harness.ts";
import { runPromise } from "../logs.ts";
import { reviewHolder } from "../process-claims.ts";

test("activation does not adopt existing reviews on boot or read-only lookup", async () => {
  const first = await harness(repo());
  let next: Harness | undefined;

  try {
    const opened = await first.call("directorate_seal", {
      target: { kind: "local" },
    });

    const seal = sealOf(opened.content);
    assert.ok(await reviewHolder(seal));

    next = await reload(first);
    await settled();
    assert.equal(await reviewHolder(seal), undefined);

    const listed = await next.call("directorate_ledger_list", {});
    assert.ok(listed.content.includes(seal));
    assert.equal(await reviewHolder(seal), undefined);

    await next.call("directorate_diff", { seal });
    assert.ok(await reviewHolder(seal));
  } finally {
    await runPromise(Scope.close((next ?? first).scope, Exit.void));
  }
});
