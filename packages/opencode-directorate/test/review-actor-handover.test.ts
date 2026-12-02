// Two activations of one Location sharing a state root, as an overlapping reload leaves them: a review's live writer
// moves to whichever activation is asked, mid-review, and back; each command reads what the other committed. A dead
// letter would log a warning, which fails the test.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { Effect, Schema } from "effect";

import { reviewClaim } from "../src/platform/claims.ts";
import { StoreVersion } from "../src/records/records.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import * as protocol from "../src/workflow/review/protocol.ts";
import { bareSeal } from "./fixtures.ts";
import { harness, reload, repo, state } from "./harness.ts";
import { runPromise } from "./logs.ts";
import { useProcessClaims, writerCapabilities } from "./process-claims.ts";

/** Who holds the review's claim in this process now. */
const holderOf = (seal: string) =>
  runPromise(
    useProcessClaims((claims) =>
      claims.holderOf(reviewClaim(SealIdSchema.make(seal)))
    ).pipe(Effect.provide(writerCapabilities))
  );

const readReceipts = (seal: string) => {
  const file = path.join(state, seal, "seal.json");
  assert.ok(
    file.startsWith(state),
    "the test reads only the harness's state root"
  );

  const stored: { regions: { ownerRead?: unknown }[] } = JSON.parse(
    readFileSync(file, "utf-8")
  );

  return stored.regions.filter((r) => r.ownerRead !== undefined).length;
};

test("two activations sharing a state root hand a review's writer over on demand, mid-review, and back", async () => {
  const dir = repo();
  const first = await harness(dir, "handover");

  const { content } = await first.call("directorate_seal", {
    target: { kind: "local" },
  });

  const seal = first.sealOf(content);

  await first.call("directorate_diff", { seal });
  const held = await holderOf(seal);
  assert.ok(held, "the first activation's actor holds the review");

  // The same Location again, while the first still runs.
  const second = await harness(dir, "handover");
  await second.call("directorate_diff", { seal });
  const moved = await holderOf(seal);
  assert.ok(moved && moved.epoch !== held.epoch, "the writer moved on demand");

  await first.call("directorate_diff", { seal });
  const back = await holderOf(seal);
  assert.equal(back?.epoch, held.epoch, "and back");
  assert.equal(readReceipts(seal), 2, "each read what the other committed");

  // An overlapping reload of the first hands its live reviews over as it closes.
  const reloaded = await reload(first, true);
  await reloaded.call("directorate_diff", { seal });
  assert.ok(readReceipts(seal) >= 2);
});

test("Review output codecs retain exact finite epochs and decoded records", () => {
  const seal = bareSeal({});
  const version = StoreVersion.make({ commit: null, ledger: null, seal: null });
  const decode = Schema.decodeUnknownSync(protocol.TransactedSchema);
  const isResult = Schema.is(protocol.TransactedSchema);

  for (const at of [-0, 17.5, Number.MAX_VALUE, -Number.MIN_VALUE]) {
    const fields = { at, outcome: "revised", seal, version };
    const result = decode(fields);

    assert.ok(Object.is(result.at, at), "epoch stays exact");
    assert.equal(result.seal, seal);
    assert.equal(result.version, version);
    assert.equal(
      isResult({ ...fields, seal: { ...seal } }),
      false,
      "plain seal data is not a decoded Seal instance"
    );
  }

  assert.equal(
    isResult({ at: Infinity, outcome: "revised", seal, version }),
    false
  );
  assert.equal(
    Schema.is(protocol.SettingsOutputSchema)({ frozen: true, line: undefined }),
    true
  );
  assert.equal(
    Schema.is(protocol.SettingsOutputSchema)({
      frozen: false,
      line: "unreadable",
    }),
    true
  );
  assert.equal(
    Schema.is(protocol.SettingsOutputSchema)({ frozen: true, line: null }),
    false
  );
});
