import { test } from "bun:test";
import assert from "node:assert/strict";

import { ActivationIdSchema } from "../src/platform/activation-id.ts";
import { inspection } from "../src/platform/mailroom/inspect.ts";
import { inspectionDeadLetters, inspectionQuiet } from "./globals.ts";
import { verifyLogs } from "./logs.ts";

// This deliberately creates a dead letter, so it runs outside the plugin
// harness shard whose afterEach requires a clean inspection counter.
test("inspection observers track quiescence probes and dead letters", async () => {
  const table = inspection();
  const initialDeadLetters = table.deadLetters;
  const busy = ActivationIdSchema.make("busy");

  assert.equal(inspectionDeadLetters(), initialDeadLetters);
  assert.equal(inspectionQuiet(), true);

  try {
    table.settled.set(busy, () => false);
    assert.equal(inspectionQuiet(), false);
    table.settled.set(busy, () => true);
    assert.equal(inspectionQuiet(), true);
    table.settled.delete(busy);
    await verifyLogs();
    table.deadLetters += 1;
    assert.equal(inspectionDeadLetters(), initialDeadLetters + 1);
    await assert.rejects(verifyLogs, /dropped 1 events \(dead letters\)/u);
  } finally {
    table.settled.delete(busy);
  }
});
