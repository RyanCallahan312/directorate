import { afterEach, describe, test } from "bun:test";
// The Directive relay over fake Records and ReportReader: which markers in which relayed results it replaces, what it
// reads to do so, and what it leaves untouched. The registered hook and the caller's real history are in
// test/plugin-review/relay.test.ts.
import assert from "node:assert/strict";

import type { SessionContext } from "@opencode/plugin/effect/session";
import { DateTime, Effect, Layer } from "effect";

import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { Records, ReportReader } from "../../src/records/records.ts";
import { directiveMarker } from "../../src/report/relay-marker.ts";
import { directiveRelay } from "../../src/report/relay.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import type { SealId } from "../../src/seal/seal-id.ts";
import { bareSeal } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const T0 = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const LEAD = SessionIdSchema.make("ses_lead");
const OTHER = SessionIdSchema.make("ses_other");

const ONE = SealIdSchema.make("directorate-20260101000000-aaaaa1");
const TWO = SealIdSchema.make("directorate-20260101000000-aaaaa2");
const OPEN = SealIdSchema.make("directorate-20260101000000-aaaaa3");

const filed = (id: SealId) =>
  bareSeal({ id, ownerSession: LEAD }).withProtocol({ reportedAt: T0 });

/** The store: two Directives the lead filed, and one review still open. */
const SEALS = new Map([
  [ONE, filed(ONE)],
  [TWO, filed(TWO)],
  [OPEN, bareSeal({ id: OPEN, ownerSession: LEAD })],
]);

/** Directive ONE quotes TWO's marker in its own text. */
const DIRECTIVES = new Map([
  [ONE, `Directive one, quoting ${directiveMarker(TWO)}`],
  [TWO, "Directive two"],
]);

type Message = SessionContext["messages"][number];

/** A result the host relays into the caller's session, as a user message carrying the child's metadata. */
const result = (
  text: string,
  o: {
    agent?: string;
    childID?: string;
    role?: "assistant" | "user";
    source?: string;
  } = {}
): Message => ({
  content: [{ text, type: "text" }],
  metadata: {
    agent: o.agent ?? "directorate_liaison",
    childID: o.childID ?? LEAD,
    source: o.source ?? "subagent",
  },
  role: o.role ?? "user",
});

/** A Liaison's result with the parts `content`. */
const parts = (
  ...content: Extract<Message, { role: "user" }>["content"]
): Message => ({
  content,
  id: "msg_result",
  metadata: { agent: "directorate_liaison", childID: LEAD, source: "subagent" },
  role: "user",
});

/** Runs the relay over `messages` and returns them, with each seal and Directive the fakes were asked for. */
const relayed = async (messages: Message[]) => {
  const reads: string[] = [];

  return await runPromise(
    Effect.gen(function* relayOnce() {
      const relay = yield* directiveRelay;
      yield* relay(messages);

      return { messages, reads };
    }).pipe(
      Effect.provide([
        Layer.mock(Records, {
          root: "/unused-store",
          find: (id: SealId) =>
            Effect.sync(() => {
              reads.push(`seal ${id}`);

              return SEALS.get(id);
            }),
        }),
        Layer.succeed(ReportReader, {
          readReport: (id: SealId) =>
            Effect.sync(() => {
              reads.push(`Directive ${id}`);

              return DIRECTIVES.get(id) ?? "";
            }),
        }),
      ])
    )
  );
};

describe("directiveRelay", () => {
  test("a marker repeated across a Liaison's results reads its seal once and is replaced at every place", async () => {
    const marker = directiveMarker(TWO);

    assert.deepEqual(
      await relayed([result(`${marker} and ${marker}`), result(marker)]),
      {
        messages: [
          result("Directive two and Directive two"),
          result("Directive two"),
        ],
        reads: [`seal ${TWO}`, `Directive ${TWO}`],
      }
    );
  });

  test("a marker quoted inside a relayed Directive stays text", async () => {
    assert.deepEqual(
      await relayed([
        result(`${directiveMarker(ONE)}\n${directiveMarker(TWO)}`),
      ]),
      {
        messages: [
          result(
            `Directive one, quoting ${directiveMarker(TWO)}\nDirective two`
          ),
        ],
        reads: [
          `seal ${ONE}`,
          `Directive ${ONE}`,
          `seal ${TWO}`,
          `Directive ${TWO}`,
        ],
      }
    );
  });

  test("a review not yet reported leaves its marker and reads no Directive", async () => {
    const marker = directiveMarker(OPEN);

    assert.deepEqual(await relayed([result(marker)]), {
      messages: [result(marker)],
      reads: [`seal ${OPEN}`],
    });
  });

  test("a seal another session owns leaves the marker", async () => {
    const marker = directiveMarker(TWO);

    assert.deepEqual(await relayed([result(marker, { childID: OTHER })]), {
      messages: [result(marker, { childID: OTHER })],
      reads: [`seal ${TWO}`],
    });
  });

  test("a result that is not a Liaison's subagent result relayed as a user message is not read", async () => {
    const marker = directiveMarker(TWO);

    const others = [
      result(marker, { agent: "explore" }),
      result(marker, { source: "synthetic" }),
      result(marker, { role: "assistant" }),
    ];

    assert.deepEqual(await relayed(others), {
      messages: [
        result(marker, { agent: "explore" }),
        result(marker, { source: "synthetic" }),
        result(marker, { role: "assistant" }),
      ],
      reads: [],
    });
  });

  test("each text part is relayed in place, and the message's other fields are kept", async () => {
    assert.deepEqual(
      await relayed([
        parts(
          { text: `first ${directiveMarker(TWO)}`, type: "text" },
          { text: "no marker", type: "text" },
          { text: directiveMarker(TWO), type: "text" }
        ),
      ]),
      {
        messages: [
          parts(
            { text: "first Directive two", type: "text" },
            { text: "no marker", type: "text" },
            { text: "Directive two", type: "text" }
          ),
        ],
        reads: [`seal ${TWO}`, `Directive ${TWO}`],
      }
    );
  });
});
