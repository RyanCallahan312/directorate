import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { Ref as LocationRef } from "@opencode/schema/location";
import * as SessionEvent from "@opencode/schema/session-event";
import { Schema } from "effect";

import { hostLocationKey, oweEvent } from "../../src/platform/platform.ts";
import type { HostEvent } from "../../src/platform/station.ts";
import { harness, repo } from "../harness.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

test("Dispatch ignores an owed raw move without data and a shutdown with an invalid epoch", async () => {
  const h = await harness(repo());

  // SAFETY: The owed table forwards the object unchanged; this deliberately violates the host packet type.
  const moved = { type: "session.moved" } as HostEvent;

  const at = Schema.decodeSync(LocationRef)({ directory: h.built.dir });
  await runPromise(oweEvent(hostLocationKey(at), moved));
  await h.bus.emit({
    created: Number.NaN,
    data: { reason: "shutdown", sessionID: h.S("unbound") },
    type: "session.execution.interrupted",
  });
});

test("Dispatch converts a delivery epoch before an unbound routing miss", async () => {
  expectWarnings(
    /the review's share of a session\.inbox\.delivered event failed[\s\S]*Invalid date/u
  );

  const h = await harness(repo());

  await h.bus.emit({
    created: Number.NaN,
    data: { inboxID: "msg_unbound", sessionID: h.S("unbound") },
    type: "session.inbox.delivered",
  });
});

test("the Station tap leaves ignored creation and unrouted inbox payloads to their original validation boundaries", async () => {
  const h = await harness(repo());
  const sessionID = h.S("unbound");
  const parentID = h.S("parent");

  const outside = { agent: "build", parentID, sessionID, title: 123 };
  const inbox = { inboxID: "inb_outside", sessionID };

  assert.throws(() =>
    Schema.decodeUnknownSync(SessionEvent.Created.data.fields.title)(
      outside.title
    )
  );
  assert.throws(() =>
    Schema.decodeSync(SessionEvent.Created.data.fields.parentID)(
      "not-a-session"
    )
  );
  assert.throws(() =>
    Schema.decodeSync(SessionEvent.InboxDelivered.data)(inbox)
  );

  await h.bus.emit({ data: outside, type: "session.created" });
  await h.bus.emit({
    data: { ...outside, parentID: "not-a-session", title: "ignored" },
    type: "session.created",
  });
  await h.bus.emit({ data: inbox, type: "session.inbox.delivered" });
  await h.bus.emit({ data: inbox, type: "session.inbox.cancelled" });
  await h.bus.emit({
    data: {
      ...inbox,
      item: {
        payload: { text: "continue\n\n[Directorate follow-up: call]" },
        type: "user",
      },
    },
    type: "session.inbox.enqueued",
  });
});
