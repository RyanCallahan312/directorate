import { test } from "bun:test";
import assert from "node:assert/strict";

import { Struct, DateTime, Schema } from "effect";

import { Dispatch, launchTitle } from "../../src/dispatch/run.ts";
import { claimed } from "../../src/dispatch/settlement.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { bareSeal } from "../fixtures.ts";

test("a child claims the first exact duplicate only when no run already owns its session", () => {
  const child = SessionIdSchema.make("ses_duplicate");

  const first = Dispatch.make({
    agent: "directorate_auditor",
    call: CallIdSchema.make("same-call"),
    prompt: "first launch",
    startedAt: DateTime.makeUnsafe(0),
    status: "launching",
  });

  const duplicate = Dispatch.make(
    Struct.assign(first, { prompt: "second launch" } as const)
  );

  const owner = Dispatch.make(
    Struct.assign(first, { session: child, status: "completed" } as const)
  );

  const claim = (children: readonly Dispatch[]) =>
    claimed(bareSeal({ children }), child, first.agent, launchTitle(first));

  const linked = claim([first, duplicate]);

  assert.deepEqual(
    linked?.children,
    [
      Dispatch.make(
        Struct.assign(first, { session: child, status: "running" } as const)
      ),
      duplicate,
    ],
    "the second exact match remains unlinked"
  );
  assert.equal(linked?.children[1], duplicate);
  assert.equal(
    claim([first, duplicate, owner]),
    undefined,
    "a later owner prevents even the first exact match"
  );

  const decode = Schema.decodeUnknownSync(Dispatch);
  const stored = Schema.encodeSync(Dispatch)(first);
  assert.throws(() => decode({ ...stored, endedAt: null }), /endedAt/u);

  const uncheckedSession = SessionIdSchema.make("unchecked", {
    disableChecks: true,
  });

  const uncheckedOwner = Dispatch.make(
    Struct.assign(owner, { session: uncheckedSession }),
    { disableChecks: true }
  );

  const held = bareSeal({ children: [first, uncheckedOwner] });
  const unlinked = bareSeal({ children: [first, duplicate] });

  assert.doesNotThrow(() => {
    assert.equal(
      claimed(held, uncheckedSession, first.agent, launchTitle(first)),
      undefined
    );
  }, "the held session shields an unchecked earlier candidate from transition validation");
  assert.throws(
    () => claimed(unlinked, uncheckedSession, first.agent, launchTitle(first)),
    /Schema validation failed/u,
    "a new link still validates the session it would persist"
  );
});
