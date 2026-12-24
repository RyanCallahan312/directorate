import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import { fromPartial } from "@total-typescript/shoehorn";
import { createEffectActor, join } from "@xstate/effect";
import { Context, Effect, Exit, Layer, Option, Stream } from "effect";

import { Auditor } from "../../../src/agents/agent.ts";
import { LaunchOrigins } from "../../../src/dispatch/dispatch.ts";
import { ActivationIdSchema } from "../../../src/platform/activation-id.ts";
import {
  SessionHints,
  WriterClaims,
  reviewClaim,
} from "../../../src/platform/claims.ts";
import {
  CallIdSchema,
  SessionIdSchema,
} from "../../../src/platform/host-id.ts";
import type { Host } from "../../../src/platform/host.ts";
import { HostLocationKeySchema } from "../../../src/platform/host/records.ts";
import { RequestIdSchema } from "../../../src/platform/mailroom/reply-channel.ts";
import { StationTap } from "../../../src/platform/station/duties.ts";
import type { HostEvent } from "../../../src/platform/station/protocol.ts";
import { routeLogic } from "../../../src/platform/station/route-effect.ts";
import { StreamItems } from "../../../src/platform/station/stream-items.ts";
import { tapping, untapping } from "../../../src/platform/station/taps.ts";
import { ActiveSeal } from "../../../src/records/records.ts";
import { activationLatches } from "../../../src/review/binding/effects.ts";
import { BackgroundWrite } from "../../../src/seal/door.ts";
import { ReviewDoor } from "../../../src/seal/seal.ts";
import { sessionRouting } from "../../../src/seal/session-routing.ts";
import { runPromise, verifyLogs } from "../../logs.ts";
import { fixture } from "../../review-services/review-fixture.ts";

afterEach(verifyLogs);

test("the superseded Station tap never applies a same-Location event", async () => {
  await runPromise(
    Effect.gen(function* tapPrecedence() {
      const location = HostLocationKeySchema.make("controls-tap-precedence");
      const old = ActivationIdSchema.make("controls-tap-old");
      const newer = ActivationIdSchema.make("controls-tap-new");

      for (const activation of [old, newer]) {
        yield* Effect.acquireRelease(tapping(location, activation), () =>
          untapping(location, activation)
        );
      }

      // SAFETY: routing and this tap use only the event's name and id.
      const event = fromPartial<HostEvent>({
        id: "controls-tap-event",
        type: "session.idle",
      });

      const items = yield* StreamItems;
      const { item } = yield* items.enqueue(Option.some(event));
      const applied: string[] = [];

      const route = (activation: typeof old) =>
        createEffectActor(routeLogic, {
          input: { activation, item, location },
        }).pipe(
          Effect.flatMap(join),
          Effect.provideService(StationTap, {
            applyEvent: () =>
              Effect.sync(() => {
                applied.push(activation);
              }),
            subscribe: Stream.die("unexpected subscription"),
          })
        );

      yield* route(old);
      yield* route(newer);

      assert.deepEqual(
        applied,
        [newer],
        "the superseded tap never handles the event"
      );
    }).pipe(
      Effect.provide(Layer.merge(StreamItems.layer, SessionHints.layer)),
      Effect.scoped
    )
  );
});

test("Binding cancellation prevents a guarded precommit step", async () => {
  await runPromise(
    Effect.gen(function* cancelledBeforeCommit() {
      const request = RequestIdSchema.make("controls-binding-cancellation");
      const latches = yield* activationLatches;

      yield* latches.checkCancelled(request);
      yield* latches.trip(request);
      const guarded = yield* Effect.exit(latches.checkCancelled(request));

      assert.ok(
        Exit.isFailure(guarded),
        "the cancelled start cannot reach its precommit step"
      );
    })
  );
});

test("retention sees a Review held by another activation", async () => {
  const { id, layer, open } = fixture();

  await runPromise(
    Effect.gen(function* remoteClaim() {
      const first = yield* Layer.build(layer());
      const second = yield* Layer.build(layer());
      yield* open.pipe(Effect.provideContext(first));

      const { mutate } = Context.get(first, ReviewDoor);
      yield* mutate(id, BackgroundWrite.make({}), () =>
        Effect.succeed({ out: undefined })
      );

      assert.equal(
        yield* Context.get(second, ActiveSeal).claimed(id),
        true,
        "held by another activation"
      );
    }).pipe(Effect.scoped)
  );
});

test("taking an unheld launch origin does not start a Review writer", async () => {
  const { id, layer, open } = fixture();

  await runPromise(
    Effect.gen(function* unheldOrigin() {
      yield* open;
      const origins = yield* LaunchOrigins;
      const claims = yield* WriterClaims;
      const call = CallIdSchema.make("controls-launch-origin");
      const parent = SessionIdSchema.make("ses_controls_origin");

      yield* origins.launch(call, id, parent);
      assert.equal(yield* origins.takeOrigin(call), id);
      assert.equal(
        yield* claims.holderOf(reviewClaim(id)),
        undefined,
        "origin lookup does not claim an unheld Review"
      );
    }).pipe(Effect.provide(layer()), Effect.scoped)
  );
});

test("a hook leaves an unhinted dispatch unresolved without scanning Records", async () => {
  await runPromise(
    Effect.gen(function* noStoreScan() {
      const hints = yield* SessionHints;
      const child = SessionIdSchema.make("ses_controls_unhinted_child");
      const parentID = SessionIdSchema.make("ses_controls_unhinted_parent");

      // SAFETY: this lookup asks only for the child's parent and agent.
      const host = fromPartial<Host["Service"]>({
        session: { get: () => Effect.succeed({ agent: Auditor.id, parentID }) },
      });

      let scans = 0;

      const routing = sessionRouting(
        host,
        hints,
        {
          find: () => Effect.undefined,
          list: () =>
            Effect.sync(() => {
              scans += 1;

              return [];
            }),
        },
        () => Effect.undefined
      );

      assert.equal(yield* routing.hinted(child), undefined);
      assert.equal(
        scans,
        0,
        "a hook does not scan past missing hints and markers"
      );
    }).pipe(Effect.provide(SessionHints.layer))
  );
});
