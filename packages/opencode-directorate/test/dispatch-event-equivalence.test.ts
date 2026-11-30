import assert from "node:assert/strict";
import { test } from "node:test";

import { DateTime, Match } from "effect";

import { SessionEventTypeSchema } from "../src/feature/dispatch/events.ts";
import type { SessionEvent } from "../src/feature/dispatch/events.ts";
import { mayBeFollowUp } from "../src/feature/dispatch/lifecycle.ts";
import {
  sessionEvidence,
  SessionEvidenceSchema,
} from "../src/feature/dispatch/session-evidence.ts";
import { MessageIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import {
  isShutdown,
  isUserInput,
  isUserStop,
} from "../src/platform/platform.ts";

const ignored = ["Ignored"];

const project = (event: SessionEvent) =>
  SessionEvidenceSchema.match(sessionEvidence(event), {
    Cancelled: ({ at, inbox }) => [
      "Cancelled",
      DateTime.toEpochMillis(at),
      inbox,
    ],
    ChildCreated: ({ agent, parent, title }) => [
      "ChildCreated",
      agent,
      parent,
      title,
    ],
    Deleted: () => ["Deleted"],
    Delivered: ({ at, inbox }) => [
      "Delivered",
      DateTime.toEpochMillis(at),
      inbox,
    ],
    Enqueued: ({ inbox, text }) => ["Enqueued", inbox, text],
    ExecutionEnded: ({ at, status }) => [
      "ExecutionEnded",
      DateTime.toEpochMillis(at),
      status,
    ],
    Idle: ({ at }) => ["Idle", DateTime.toEpochMillis(at)],
    Ignored: () => ignored,
    UserStopped: ({ at }) => ["UserStopped", DateTime.toEpochMillis(at)],
  });

const previousTime = (created: number) =>
  DateTime.toEpochMillis(DateTime.makeUnsafe(created));

const previous = Match.type<SessionEvent>().pipe(
  Match.discriminatorsExhaustive("type")({
    "session.created": (event) =>
      event.data.parentID
        ? [
            "ChildCreated",
            String(event.data.agent ?? ""),
            event.data.parentID,
            event.data.title,
          ]
        : ignored,
    "session.deleted": () => ["Deleted"],
    "session.execution.failed": ({ created }) => [
      "ExecutionEnded",
      previousTime(created),
      "failed",
    ],
    "session.execution.interrupted": (event) => {
      if (isShutdown(event.data.reason)) {
        return ignored;
      }

      return isUserStop(event.data.reason)
        ? ["UserStopped", previousTime(event.created)]
        : ["ExecutionEnded", previousTime(event.created), "failed"];
    },
    "session.execution.succeeded": ({ created }) => [
      "ExecutionEnded",
      previousTime(created),
      "completed",
    ],
    "session.idle": ({ created }) => ["Idle", previousTime(created)],
    "session.inbox.cancelled": ({ created, data }) => [
      "Cancelled",
      previousTime(created),
      data.inboxID,
    ],
    "session.inbox.delivered": ({ created, data }) => [
      "Delivered",
      previousTime(created),
      data.inboxID,
    ],
    "session.inbox.enqueued": ({ data: { inboxID, item } }) =>
      isUserInput(item) && mayBeFollowUp(item.payload.text)
        ? ["Enqueued", inboxID, item.payload.text]
        : ignored,
    "session.moved": () => ignored,
  })
);

test("host event routing equivalence over 10,000 fixed-seed tap observations", () => {
  let seed = 2_211_768_215n;

  const sample = () => {
    seed = (seed * 1_664_525n + 1_013_904_223n) % 4_294_967_296n;

    return Number(seed / 131_072n);
  };

  const reasons = ["shutdown", "user", "system"] as const;

  for (let i = 0; i < 10_000; i += 1) {
    const agent = sample() % 3 ? `agent-${i}` : undefined;
    const inboxID = MessageIdSchema.make(`msg_${i}`);

    const parentID =
      sample() % 3 ? SessionIdSchema.make(`ses_parent-${i}`) : undefined;

    const payload = {
      text: `prompt ${i}${sample() % 2 ? `\n\n[Directorate follow-up: call-${i}]` : ""}`,
    };

    // SAFETY: only the union's discriminator and these event-specific fields reach Dispatch.
    const event = Object.assign(Object.create(null) as SessionEvent, {
      created: (sample() - 10_000) / 8,
      data: {
        agent,
        inboxID,
        item: { payload, type: sample() % 2 ? "user" : "synthetic" },
        parentID,
        reason: reasons[sample() % reasons.length],
        sessionID: SessionIdSchema.make(`ses_child-${i}`),
        title: sample() % 2 ? `title-${i}` : undefined,
      },
      type: SessionEventTypeSchema.literals[
        sample() % SessionEventTypeSchema.literals.length
      ],
    });

    assert.deepEqual(project(event), previous(event), `case ${i}`);
  }
});
