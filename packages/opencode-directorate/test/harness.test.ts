// The test harness's own guarantees: two Location activations share one state root and one host store, and a reload,
// with or without overlap, hands a review to the activation that replaces the old one.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  harness,
  reload,
  repo,
  sealOf,
  settled,
  twoLocations,
} from "./harness.ts";
import type { Harness } from "./harness.ts";

const seal = async (h: Harness) => {
  const sealed = await h.call("directorate_seal", {
    mode: "default",
    target: { kind: "auto" },
  });

  return sealOf(sealed.content);
};

test("two Location activations share the state root and the host store: each lists the other's review", async () => {
  const { first, second } = await twoLocations(repo(), repo());
  const id = await seal(first);

  assert.notEqual(first.S("lead"), second.S("lead"), "their sessions differ");
  assert.notEqual(first.scope, second.scope, "each has its own scope");

  // The second activation reads the first's review from the shared state root.
  const listed = await second.call("directorate_ledger_list", { seal: id });

  assert.match(listed.content, new RegExp(`^seal ${id} · default`, "u"));
  assert.match(listed.content, /No entries\./u);
});

test("a reload closes the old activation and the new one resumes its review; an overlapping one is built first", async () => {
  const h = await harness(repo(), "harness-reload");
  const id = await seal(h);
  const reloaded = await reload(h);

  assert.notEqual(reloaded.scope, h.scope);

  const read = await reloaded.call("directorate_ledger_list", { seal: id });

  assert.match(read.content, new RegExp(`^seal ${id} · default`, "u"));

  const overlapped = await reload(reloaded, true);
  const again = await overlapped.call("directorate_ledger_list", { seal: id });

  assert.equal(again.content, read.content);
});

test("ending a test cancels its wait for quiescence", async () => {
  const controller = new AbortController();
  const waiting = settled(undefined, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
});
