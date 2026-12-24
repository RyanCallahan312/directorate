import { test } from "bun:test";
import assert from "node:assert/strict";

import { fromPartial } from "@total-typescript/shoehorn";
import { DateTime, Effect } from "effect";

import { Dispatch } from "../../src/dispatch/run.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { SessionHints } from "../../src/platform/platform.ts";
import type { Host } from "../../src/platform/platform.ts";
import { sessionRouting } from "../../src/seal/session-routing.ts";
import { bareSeal } from "../fixtures.ts";
import { runPromise } from "../logs.ts";

test("active session routing reads a cold child once and a parent-hint hit zero times", async () => {
  await runPromise(
    Effect.gen(function* countLookups() {
      const hints = yield* SessionHints;
      const agent = "directorate_auditor";
      const parentID = SessionIdSchema.make("ses_routing_parent");

      const children = ["cold", "hit", "miss"].map((name) =>
        SessionIdSchema.make(`ses_routing_${name}`)
      );

      const [cold, hit, miss] = children;
      assert.ok(cold && hit && miss);
      const startedAt = yield* DateTime.now;

      const seal = bareSeal({
        children: children.map((session) =>
          Dispatch.make({
            agent,
            call: CallIdSchema.make(`call_${session}`),
            prompt: "Check routing",
            session,
            startedAt,
            status: "running",
          })
        ),
        ownerSession: parentID,
      });

      const reads: string[] = [];

      // SAFETY: routing reads only the child's agent and parentID from session.get.
      const host = fromPartial<Host["Service"]>({
        session: {
          get: ({ sessionID }: { sessionID: string }) =>
            Effect.sync(() => {
              reads.push(sessionID);

              return { agent, parentID };
            }),
        },
      });

      const routing = sessionRouting(
        host,
        hints,
        {
          find: () => Effect.succeed(seal),
          list: () => Effect.succeed([seal]),
        },
        () => Effect.undefined
      );

      assert.equal(yield* routing.active(cold), seal);
      assert.deepEqual(
        reads.splice(0),
        [cold],
        "cold child fallback reads session.get exactly once"
      );

      yield* hints.hintSeal(parentID, seal.id);
      yield* hints.hintParent(hit, parentID);
      assert.equal(yield* routing.active(hit), seal);
      assert.deepEqual(
        reads.splice(0),
        [],
        "parent-hint hit skips session.get"
      );

      yield* hints.dropSealHint(parentID, seal.id);
      yield* hints.hintParent(miss, parentID);
      assert.equal(yield* routing.active(miss), seal);
      assert.deepEqual(
        reads,
        [miss],
        "parent-hint miss reads session.get exactly once"
      );
    }).pipe(Effect.provide(SessionHints.layer))
  );
});
