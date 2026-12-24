import { test } from "bun:test";
// directorate_map through the plugin: the Change Map of a sealed change, without a generating host.
import assert from "node:assert/strict";

import { Predicate, Effect, FileSystem, Path } from "effect";

import { diffName } from "../../src/records/artifacts.ts";
import { runScoped } from "../effect-test.ts";
import { harness, repo, sealOf, state } from "../harness.ts";
import { LIAISON } from "../plugin-support.ts";

test("directorate_map gives the Liaison the overview and an Auditor one cluster's files, and records no reads", async () => {
  const { call } = await harness(repo());

  const { content: sealed } = await call(
    "directorate_seal",
    { mode: "standard", target: { kind: "local" } },
    LIAISON,
    "lead"
  );

  const seal = sealOf(sealed);
  const overview = await call("directorate_map", { seal }, LIAISON, "lead");

  assert.match(
    overview.content,
    /^\[change map directorate-\S+ · 2 files, \d+ changed lines · 2 of 2 files accounted in 1 clusters · mechanical\]$/mu
  );

  const cluster = await call(
    "directorate_map",
    { cluster: "C1", seal },
    "directorate_auditor",
    "a"
  );

  assert.match(cluster.content, /^- src\/a\.ts · /mu);
  assert.match(cluster.content, /^- src\/b\.ts · /mu);

  const report = await call("directorate_report", { seal }).catch(String);

  assert.ok(Predicate.isString(report));
  assert.match(
    report,
    /Protocol hold \(Coverage\): 2 of 2 regions unread/u,
    "the map reads nothing for coverage"
  );
});

test("[case:change-map-no-patch] directorate_map answers with the mechanical Change Map without reading the sealed patch", async () => {
  const { call } = await harness(repo());

  const { content: sealed } = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed);

  await runScoped(
    Effect.gen(function* dropPatch() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      yield* fs.remove(path.join(state, seal, diffName(0)));
    })
  );

  const overview = await call("directorate_map", { seal });

  assert.match(
    overview.content,
    /^\[change map \S+ · 2 files, \d+ changed lines · 2 of 2 files accounted in 1 clusters · mechanical\]$/mu,
    "[assert:map-reads-no-patch] a mechanical map needs no patch"
  );
});
