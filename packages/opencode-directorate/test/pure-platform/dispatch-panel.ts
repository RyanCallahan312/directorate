import { test } from "bun:test";
import assert from "node:assert/strict";

import { Struct, DateTime } from "effect";

import {
  missingSeats,
  openSeat,
  panelSeats,
} from "../../src/dispatch/panel.ts";
import {
  Dispatch,
  followUpPrompt,
  mayBeFollowUp,
} from "../../src/dispatch/run.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { Region } from "../../src/seal/region.ts";
import { bareSeal } from "../fixtures.ts";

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

test("an outstanding latest run reserves its seat, and the first free seat follows configuration order", () => {
  const regions = [region("one", [b])];

  const running = Dispatch.make(
    Struct.assign(finished(a), {
      call: CallIdSchema.make("new-reader"),
      endedAt: undefined,
      status: "running",
    } as const)
  );

  const reserved = bareSeal({
    children: [finished(a), running],
    panel: [first, second],
    regions,
  });

  assert.equal(
    openSeat(reserved),
    second,
    "the latest live run reserves its seat"
  );
  assert.equal(panelSeats(reserved)[0]?.status, "running");

  const free = bareSeal({ panel: [second, first], regions });

  assert.equal(openSeat(free), second, "configuration order wins over sorting");
  assert.equal(
    openSeat(bareSeal({ panel: [second, first] })),
    undefined,
    "a review without regions has nothing to allocate"
  );
});

test("follow-up prefilter: a generated follow-up prompt passes, ordinary input does not", () => {
  assert.ok(
    mayBeFollowUp(
      followUpPrompt({ call: CallIdSchema.make("c1"), prompt: "check F2" })
    )
  );
  assert.ok(!mayBeFollowUp("check F2"));
  assert.ok(!mayBeFollowUp("[Directorate follow-up: c1]"));
});
