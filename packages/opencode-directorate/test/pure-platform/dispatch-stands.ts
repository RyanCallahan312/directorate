// A recovery read settles a run only while the host's latest word is still the end it read. Within one millisecond the
// session's record can show the same busy and idle times after a new execution began; only its history's last message
// tells them apart. The property suite's barrier cannot hold the sweep's last read before the door (its history read
// again after the record settled), so this pins the last-message check on its own.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { DateTime } from "effect";

import { Dispatch } from "../../src/feature/dispatch/lifecycle.ts";
import type { Reread } from "../../src/feature/dispatch/protocol.ts";
import { reconciled } from "../../src/feature/dispatch/settlement.ts";
import {
  CallIdSchema,
  MessageIdSchema,
  SessionIdSchema,
} from "../../src/platform/host-id.ts";
import { bareSeal } from "../fixtures.ts";
import { verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const CHILD = SessionIdSchema.make("ses_stands-child");
const STARTED = DateTime.makeUnsafe("2026-03-03T09:00:00.000Z");
const ENDED = DateTime.makeUnsafe("2026-03-03T09:00:00.001Z");

const seal = bareSeal({
  children: [
    new Dispatch({
      agent: "directorate_auditor",
      call: CallIdSchema.make("call-stands"),
      prompt: "question: q",
      session: CHILD,
      startedAt: STARTED,
      status: "running",
    }),
  ],
});

/** The sweep read the session idle after a turn's end; inside the door its record shows the same times again. */
const reread = (lastAgain: string): Reread => ({
  again: {
    busy: STARTED,
    ended: lastAgain === "msg_end",
    idle: ENDED,
    last: MessageIdSchema.make(lastAgain),
  },
  orphaned: false,
  read: {
    busy: STARTED,
    ended: true,
    idle: ENDED,
    last: MessageIdSchema.make("msg_end"),
  },
});

const settle = (seen: Reread) =>
  reconciled(seal, CHILD, [], "completed", ENDED, seen)?.children[0]?.status;

test("a recovery read whose end is still the session's last message settles the run", () => {
  assert.equal(settle(reread("msg_end")), "completed");
});

test("a recovery read whose history moved on within the same millisecond leaves the run running, though the times match", () => {
  assert.equal(
    settle(reread("msg_resumed")),
    undefined,
    "a run whose history moved on within the same millisecond stays running"
  );
});

test("pure recovery compares sighting identities without decoding them as host messages", () => {
  const seen = reread("msg_end");

  const read = {
    ...seen.read,
    last: MessageIdSchema.make("opaque-end", { disableChecks: true }),
  };

  assert.equal(settle({ ...seen, again: read, read }), "completed");
  assert.equal(
    settle({
      ...seen,
      again: {
        ...read,
        last: MessageIdSchema.make("opaque-next", { disableChecks: true }),
      },
      read,
    }),
    undefined
  );
});
