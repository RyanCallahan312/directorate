import { afterEach, test } from "bun:test";
// A subagent launch's origin is its review's own (the Review actor's `launches`), not one activation's: the subagent
// tool can return to another activation of the process (a reload between its two hooks), which still finds the review
// the call was launched for, once, from the process's hint, without bringing the review up or taking its writer: the
// review's writer keeps the claim and the origin until the call's result moves the review.
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import type { Plugin } from "@opencode/plugin/effect";
import { fromPartial } from "@total-typescript/shoehorn";
import { ConfigProvider, DateTime, Effect, Layer } from "effect";

import { platformLayer } from "../../src/composition.ts";
import { LaunchOrigins } from "../../src/dispatch/dispatch.ts";
import { Dispatch } from "../../src/dispatch/run.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { Host, Mailroom, reviewClaim } from "../../src/platform/platform.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { BackgroundWrite, ReviewDoor } from "../../src/seal/seal.ts";
import { coldReviewLayer } from "../cold-prep.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { useProcessClaims } from "../process-claims.ts";
import { withRecordFixture } from "../record-fixture.ts";
import { makeScratchDir } from "../scratch.ts";

afterEach(verifyLogs);

const LEAD = SessionIdSchema.make("ses_launches-lead");
const CALL = CallIdSchema.make("call-launches");
const T0 = DateTime.makeUnsafe("2026-08-08T09:00:00.000Z");

/** One activation's bureau over this file's own state directory; launches reach no host domain. */
const activation = (stateDir: string) =>
  coldReviewLayer.pipe(
    // SAFETY: recording and taking launch origins reaches no host domain.
    Layer.provideMerge(Layer.succeed(Host, fromPartial<Plugin.Context>({}))),
    Layer.provideMerge(platformLayer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: stateDir })
      )
    )
  );

test("a launch heard in one activation is taken once in another, which never brings its review up: its writer keeps the claim and the origin", async () => {
  await runPromise(
    Effect.gen(function* acrossActivations() {
      const stateDir = yield* makeScratchDir("directorate-launches-");
      const first = yield* Layer.build(activation(stateDir));
      const second = yield* Layer.build(activation(stateDir));
      const id = SealIdSchema.make("directorate-20260808090000-1a0c4e");

      // As the subagent tool's before-hook leaves it: the run saved as launching, then its origin recorded.
      yield* withRecordFixture((store) =>
        store.create(
          id,
          store.commit(id, {
            ledger: emptyLedger,
            out: undefined,
            seal: bareSeal({
              budgetMinutes: 60,
              children: [
                new Dispatch({
                  agent: "directorate_auditor",
                  call: CALL,
                  prompt: "question: q",
                  startedAt: T0,
                  status: "launching",
                }),
              ],
              createdAt: T0,
              deadline: DateTime.add(T0, { minutes: 60 }),
              id,
              ownerSession: LEAD,
            }),
          })
        )
      ).pipe(Effect.provide(first));

      // The registration's write ran the review in the first activation, which recorded the launch.
      yield* ReviewDoor.use((door) =>
        door
          .mutate(id, BackgroundWrite.make({}), () =>
            Effect.succeed({ out: undefined })
          )
          .pipe(
            Effect.andThen(
              LaunchOrigins.use((origins) => origins.launch(CALL, id, LEAD))
            )
          )
      ).pipe(Effect.provide(first));

      const firstEpoch = (yield* Mailroom.pipe(Effect.provide(first))).epoch;
      assert.equal(
        yield* LaunchOrigins.use((origins) => origins.lingering(id)).pipe(
          Effect.provide(first)
        ),
        true
      );

      // The subagent tool returns to the other activation.
      const taken = yield* Effect.all(
        [
          LaunchOrigins.use((origins) => origins.takeOrigin(CALL)),
          LaunchOrigins.use((origins) => origins.takeOrigin(CALL)),
        ],
        { concurrency: "unbounded" }
      ).pipe(Effect.provide(second));

      assert.deepEqual(
        taken.filter((origin) => origin !== undefined),
        [id],
        "taken once"
      );
      assert.equal(
        (yield* useProcessClaims((claims) =>
          claims.holderOf(reviewClaim(id))
        ).pipe(Effect.provide(second)))?.epoch,
        firstEpoch,
        "the writer stays where it was"
      );
      assert.equal(
        yield* LaunchOrigins.use((origins) => origins.lingering(id)).pipe(
          Effect.provide(second)
        ),
        false,
        "no review was brought up here"
      );
      assert.equal(
        yield* LaunchOrigins.use((origins) => origins.lingering(id)).pipe(
          Effect.provide(first)
        ),
        true,
        "its writer keeps the origin until the call's result moves the review"
      );
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer))
  );
});
