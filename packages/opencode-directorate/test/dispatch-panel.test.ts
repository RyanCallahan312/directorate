import assert from "node:assert/strict";
import { test } from "node:test";

import { DateTime } from "effect";

import {
  Dispatch,
  missingSeats,
  openSeat,
  panelSeats,
} from "../src/feature/dispatch/lifecycle.ts";
import { CallIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import { Region } from "../src/seal/region.ts";
import { bareSeal } from "./fixtures.ts";

const first = "p/first#thinking";
const second = "p/second";
const a = SessionIdSchema.make("ses_reader-a");
const b = SessionIdSchema.make("ses_reader-b");
const at = DateTime.makeUnsafe(0);

const finished = (session: typeof a) =>
  Dispatch.make({
    agent: "directorate_seat",
    call: CallIdSchema.make(session),
    endedAt: at,
    model: first,
    prompt: "",
    session,
    startedAt: at,
    status: "completed",
  });

const region = (id: string, readBy: readonly (typeof a)[]) =>
  Region.make({
    file: `${id}.ts`,
    id,
    newEnd: 2,
    newStart: 1,
    patchEnd: 2,
    patchStart: 1,
    readBy,
  });

test("panel seats require one completed reader of every region and allocate in configured order", () => {
  const shared = {
    children: [finished(a), finished(b)],
    panel: [first, second],
  };

  const split = bareSeal({
    ...shared,
    regions: [region("one", [a]), region("two", [b])],
  });

  assert.equal(
    panelSeats(split)[0]?.status,
    "partial",
    "split reader receipts are not full coverage"
  );
  assert.equal(openSeat(split), first);

  const full = bareSeal({
    ...shared,
    regions: [region("one", [a]), region("two", [a, b])],
  });

  assert.equal(panelSeats(full)[0]?.status, "completed");
  assert.equal(openSeat(full), second);
  assert.deepEqual(missingSeats(bareSeal(shared)), []);
});
