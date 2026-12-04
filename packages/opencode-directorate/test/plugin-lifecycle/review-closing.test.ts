import { onTestFinished, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { field } from "../blackbox/invokers.ts";
import {
  harness,
  reload,
  repo,
  sealOf,
  settled,
  state,
  testWorld,
} from "../harness.ts";
import { testSignal } from "../logs.ts";

test("recovering a filing after its notice reached the host leaves exactly one notice", async () => {
  const h = await harness(repo(), "closing-once");

  const first = await h.call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(first.content);
  const about = (text: string) => text.includes(`directive for ${seal}`);
  const owed = path.join(state, seal, "epilogue.owed");
  const report = path.join(state, seal, "report.md");
  const sealFile = path.join(state, seal, "seal.json");

  const notices: {
    id: string;
    owed: boolean;
    report: string;
    reportedAt: unknown;
  }[] = [];

  const { admit } = h.world.inbox;

  const attempts = spyOn(h.world.inbox, "admit").mockImplementation((item) => {
    if (item.type === "synthetic" && about(item.payload.text)) {
      notices.push({
        id: item.id,
        owed: existsSync(owed),
        report: readFileSync(report, "utf-8"),
        reportedAt: field(
          JSON.parse(readFileSync(sealFile, "utf-8")),
          "reportedAt"
        ),
      });
    }

    return admit(item);
  });

  onTestFinished(() => attempts.mockRestore());

  // Abandoned for a new review: filed unattended, and its owner is told.
  await h.call("directorate_seal", {
    abandon: true,
    mode: "default",
    target: { kind: "local" },
  });
  await settled(undefined, testSignal());

  assert.equal(notices.length, 1);
  const [published] = notices;
  assert.ok(published?.owed, "the epilogue is still owed while notifying");
  assert.match(published.report, /Directorate Directive/u);
  assert.ok(published.reportedAt, "the seal is already filed");
  assert.equal(
    existsSync(owed),
    false,
    "the completed notice clears the marker"
  );

  assert.equal(h.notices.filter(about).length, 1);
  const original = h.synthetics.find(({ text }) => about(text));
  assert.ok(original?.id);

  // Reconstruct a crash after the notice reached OpenCode but before the filing was acknowledged on disk.
  writeFileSync(owed, "");

  const reloaded = await reload(h);
  const shown = await reloaded.call("directorate_report", { seal });
  await settled(undefined, testSignal());

  assert.match(shown.content, /Directive/u);
  assert.equal(existsSync(owed), false, "the filing is acknowledged");
  assert.equal(reloaded.notices.filter(about).length, 0, "not told again");
  assert.deepEqual(
    notices.map(({ id }) => id),
    [original.id, original.id],
    "both attempts carry the original ID before the host deduplicates"
  );
  assert.deepEqual(
    testWorld()
      .inbox.items.filter(
        (item) => item.type === "synthetic" && about(item.payload.text)
      )
      .map(({ id }) => id),
    [original.id],
    "one notice with the original host ID in the owner's inbox"
  );
});
