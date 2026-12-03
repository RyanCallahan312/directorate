import assert from "node:assert/strict";
import { test } from "node:test";

import { DateTime } from "effect";

import { Dispatch } from "../../src/feature/dispatch/lifecycle.ts";
import { finished } from "../../src/feature/dispatch/settlement.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { bareSeal } from "../fixtures.ts";

test("ordinary runs need a current reread for record evidence and reject stale rereads for every end marker", () => {
  const at = DateTime.makeUnsafe(0);
  const session = SessionIdSchema.make("ses_end-compat");

  const seal = bareSeal({
    children: [
      Dispatch.make({
        agent: "directorate_auditor",
        call: CallIdSchema.make("end-compat"),
        prompt: "",
        session,
        startedAt: at,
        status: "running",
      }),
    ],
  });

  assert.equal(
    finished(seal, session, "completed", at, "record"),
    undefined,
    "record evidence without a reread cannot settle an outstanding run"
  );

  for (const marker of ["execution", "idle", "record"] as const) {
    const sighting = { ended: true };

    const seen =
      marker === "record"
        ? { again: sighting, orphaned: false, read: sighting }
        : undefined;

    assert.equal(
      finished(seal, session, "completed", at, marker, seen)?.children[0]
        ?.status,
      "completed",
      `${marker} settles with its required evidence`
    );
    assert.equal(
      finished(seal, session, "completed", at, marker, {
        orphaned: false,
        read: sighting,
      }),
      undefined,
      `outstanding runs must ignore a stale ${marker} reread`
    );
  }
});
