import { test } from "bun:test";
import assert from "node:assert/strict";

import {
  assertJsonCodecInventory,
  assertRegisteredCodecs,
  codecBoundaries,
} from "./arbitraries/boundaries.ts";
import { withFixtures } from "./arbitraries/source-fixtures.ts";

test("stored codec inventory classifies every JSON text boundary", async () => {
  const overrides = {
    "records/boundary-probe.cts": `const codec = async () => {
const { fromJsonString, String } = await import("effect/Schema");
const legacy = fromJsonString(String);
return legacy;
};
void codec;
`,
    "records/boundary-probe.mts": `import { fromJsonString as fromText, String } from "effect/Schema";
 const codecs = { persisted: fromText };
 export const added = codecs.persisted(String);
 const domain = { persisted: () => 0 };
 export const unrelated = domain.persisted();
 `,
    "records/boundary-probe.tsx": `import type { Plugin } from "@opencode/plugin/effect";
export const store = ({ storage }: Plugin.Context) => {
const { set: put } = storage;
 return put("ship-checkpoint:sample", null);
 };
 `,
    "records/moved-lease.mts": `import { fromJsonString as fromText, String } from "effect/Schema";
 const wireText = fromText;
 export const StoredLease = wireText(String);
 `,
  };

  const overrideFiles = new Set(Object.keys(overrides));

  const [baseline, overridden] = await Promise.all([
    assertJsonCodecInventory(),
    withFixtures(overrides, (project) =>
      codecBoundaries(project, overrideFiles)
    ),
  ]);

  assert.deepEqual(overridden, [
    "json:StoredLease",
    "json:added",
    "json:legacy",
    "storage:ship-checkpoint:sample",
  ]);

  const original = "storage:ship-attach:*";
  assert.throws(
    () => assertRegisteredCodecs([...baseline, ...overridden].toSorted()),
    /Stored boundary inventory changed/u
  );
  assert.throws(
    () =>
      assertRegisteredCodecs(
        baseline
          .map((identity) =>
            identity === original ? "storage:ship-checkpoint:sample" : identity
          )
          .toSorted()
      ),
    /Stored boundary inventory changed/u
  );
  // The inventory counts the role, regardless of which module supplies it.
  assertRegisteredCodecs(
    [
      ...baseline.filter((identity) => identity !== "json:StoredLease"),
      ...overridden.filter((identity) => identity === "json:StoredLease"),
    ].toSorted()
  );
});
