import { test } from "bun:test";
import assert from "node:assert/strict";

import { harness, reload, repo, sealOf, settled } from "../harness.ts";

test("filing closes running children and a restart serves the same Directive without sending notices", async () => {
  const h = await harness(repo(), "closing");

  const opened = await h.call("directorate_seal", {
    target: { kind: "local" },
  });

  const seal = sealOf(opened.content);
  await h.call("directorate_diff", { seal });

  const returned = await h.launch(
    "close-run",
    "directorate_auditor",
    "lens: correctness\nquestion: q",
    "worker",
    "running"
  );

  await returned();
  await settled();

  await assert.rejects(
    h.call("directorate_report", { seal }),
    /Active Personnel/u
  );
  const filed = await h.call("directorate_report", { seal });
  await settled();
  assert.ok(h.interrupted.includes(h.S("worker")));
  assert.deepEqual(h.notices, []);

  const next = await reload(h);
  const shown = await next.call("directorate_report", { seal });
  assert.equal(shown.content, filed.content);
  assert.deepEqual(next.notices, []);
});
