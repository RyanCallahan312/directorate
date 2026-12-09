import { test } from "bun:test";
// directorate_map through the plugin: the Change Map of a sealed change, without a generating host.
import assert from "node:assert/strict";

import { harness, repo, sealOf } from "../harness.ts";
import { LIAISON } from "../plugin-support.ts";

test("directorate_map gives every role the mechanical Change Map of the seal and one cluster's files, and records no reads", async () => {
  const { call } = await harness(repo());

  const { content: sealed } = await call(
    "directorate_seal",
    { mode: "standard", target: { kind: "local" } },
    LIAISON,
    "lead"
  );

  const seal = sealOf(sealed);
  const overview = await call("directorate_map", { seal });

  assert.match(
    overview.content,
    /^\[change map directorate-\S+ · 2 files, \d+ changed lines · 2 of 2 files accounted in 1 clusters · mechanical\]$/mu
  );
  assert.match(overview.content, /^- C1 src · 2 files/mu);

  const cluster = await call(
    "directorate_map",
    { cluster: "C1", seal },
    "directorate_auditor",
    "a"
  );

  assert.match(
    cluster.content,
    /^- src\/a\.ts · modified \+\d+ −\d+ · 1 region/mu
  );
  assert.match(cluster.content, /^- src\/b\.ts · modified/mu);

  const missing = await call("directorate_map", { cluster: "C9", seal });

  assert.match(missing.content, /No cluster C9; clusters are C1–C1\./u);

  const report = await call("directorate_report", { seal }).catch(String);

  assert.match(
    String(report),
    /Protocol hold \(Coverage\): 2 of 2 regions unread/u,
    "the map reads nothing for coverage"
  );
});
