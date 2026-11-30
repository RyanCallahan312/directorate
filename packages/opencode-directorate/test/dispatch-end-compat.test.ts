import assert from "node:assert/strict";
import { test } from "node:test";

import { DateTime } from "effect";

import { Dispatch } from "../src/feature/dispatch/lifecycle.ts";
import { finished } from "../src/feature/dispatch/settlement.ts";
import { CallIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import { bareSeal } from "./fixtures.ts";

test("ordinary runs accept an end without a reread, but not a stale reread", () => {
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
    finished(seal, session, "completed", at, "record")?.children[0]?.status,
    "completed",
    "the legacy record marker does not require an optional reread"
  );

  for (const marker of ["execution", "idle", "record"] as const) {
    assert.equal(
      finished(seal, session, "completed", at, marker, {
        orphaned: false,
        read: { ended: true },
      }),
      undefined,
      `outstanding runs must ignore a stale ${marker} reread`
    );
  }
});
