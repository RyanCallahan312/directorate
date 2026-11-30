import assert from "node:assert/strict";
import { test } from "node:test";

import { DateTime } from "effect";

import { Dispatch, launchTitle } from "../src/feature/dispatch/lifecycle.ts";
import { claimed } from "../src/feature/dispatch/settlement.ts";
import { CallIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import { bareSeal } from "./fixtures.ts";

test("a child claims the first exact duplicate only when no run already owns its session", () => {
  const child = SessionIdSchema.make("ses_duplicate");

  const first = Dispatch.make({
    agent: "directorate_auditor",
    call: CallIdSchema.make("same-call"),
    prompt: "first launch",
    startedAt: DateTime.makeUnsafe(0),
    status: "launching",
  });

  const duplicate = Dispatch.make({ ...first, prompt: "second launch" });

  const owner = Dispatch.make({
    ...first,
    session: child,
    status: "completed",
  });

  const claim = (children: readonly Dispatch[]) =>
    claimed(bareSeal({ children }), child, first.agent, launchTitle(first));

  const linked = claim([first, duplicate]);

  assert.deepEqual(
    linked?.children,
    [Dispatch.make({ ...first, session: child, status: "running" }), duplicate],
    "the second exact match remains unlinked"
  );
  assert.equal(linked?.children[1], duplicate);
  assert.equal(
    claim([first, duplicate, owner]),
    undefined,
    "a later owner prevents even the first exact match"
  );
});
