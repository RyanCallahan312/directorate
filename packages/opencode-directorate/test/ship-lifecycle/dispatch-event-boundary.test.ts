import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import * as SessionEvent from "@opencode/schema/session-event";
import { Result, Schema } from "effect";

import { harness, repo, settled } from "../harness.ts";
import { expectWarnings, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

test("Dispatch ignores a live shutdown interruption with an invalid epoch", async () => {
  const h = await harness(repo());

  await h.bus.emit({
    created: Number.NaN,
    data: { reason: "shutdown", sessionID: h.S("unbound") },
    type: "session.execution.interrupted",
  });
});

test("Dispatch converts a delivery epoch before an unbound routing miss", async () => {
  expectWarnings(
    /could not handle session\.inbox\.delivered event[\s\S]*Invalid date/u
  );

  const h = await harness(repo());

  await h.bus.emit({
    created: Number.NaN,
    data: { inboxID: "msg_unbound", sessionID: h.S("unbound") },
    type: "session.inbox.delivered",
  });
  // Let the Station finish routing the delivery before teardown checks the warning.
  await settled();
});

test("the Station tap leaves ignored creation and unrouted inbox payloads to their original validation boundaries", async () => {
  const h = await harness(repo());
  const sessionID = h.S("unbound");
  const parentID = h.S("parent");

  const outside = { agent: "build", parentID, sessionID, title: 123 };
  const inbox = { inboxID: "inb_outside", sessionID };

  assert.ok(
    Result.isFailure(
      Schema.decodeUnknownResult(SessionEvent.Created.data.fields.title)(
        outside.title
      )
    )
  );
  assert.ok(
    Result.isFailure(
      Schema.decodeResult(SessionEvent.Created.data.fields.parentID)(
        "not-a-session"
      )
    )
  );
  assert.ok(
    Result.isFailure(
      Schema.decodeResult(SessionEvent.InboxDelivered.data)(inbox)
    )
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
