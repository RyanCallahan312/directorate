import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";

import { Effect, Fiber } from "effect";

import { ActivationIdSchema } from "../../src/platform/activation-id.ts";
import type { Copy } from "./copies.ts";
import { slotMap } from "./slots.ts";

export const until = async (
  ready: () => boolean,
  message: string,
  signal: AbortSignal,
  remaining = 1000
): Promise<void> => {
  if (ready()) {
    return;
  }

  assert.ok(remaining > 0, message);
  await turn(undefined, { signal });
  await until(ready, message, signal, remaining - 1);
};

export const claimsOf = ({ claims }: Copy) =>
  Effect.runPromise(
    "open" in claims
      ? claims.open
      : Effect.service(claims.Claims).pipe(Effect.provide(claims.Claims.layer))
  );

export const queuedPermit = (a: Copy, b: Copy) =>
  Effect.runPromise(
    Effect.gen(function* queue() {
      const first = yield* a.processLock("overlap");
      const second = yield* b.processLock("overlap");
      const release = Promise.withResolvers<true>();
      const order: string[] = [];
      const key = "overlap:shared";

      const held = yield* Effect.forkChild(
        first.withPermit(
          "shared",
          Effect.promise(() => release.promise).pipe(
            Effect.andThen(Effect.sync(() => order.push("first released")))
          )
        ),
        { startImmediately: true }
      );

      const record = (entry: string) => Effect.sync(() => order.push(entry));

      try {
        const cancelled = yield* Effect.forkChild(
          second.withPermit("shared", record("cancelled entered")),
          { startImmediately: true }
        );

        const tail = slotMap("permits@1", "tails").get(key);
        assert.ok(
          tail instanceof Promise,
          "the shared tail is a native Promise"
        );
        assert.equal(
          slotMap("permits@1", "users").get(key),
          2,
          "the second copy queued behind the first"
        );

        const next = yield* Effect.forkChild(
          second.withPermit("shared", record("next entered")),
          { startImmediately: true }
        );

        yield* Fiber.interrupt(cancelled);
        yield* Effect.promise(() => turn());
        assert.deepEqual(
          order,
          [],
          "cancelling a waiter did not skip its predecessor"
        );
        release.resolve(true);
        yield* Fiber.join(held);
        yield* Fiber.join(next);
        assert.deepEqual(order, ["first released", "next entered"]);
        assert.equal(slotMap("permits@1", "tails").has(key), false);
        assert.equal(slotMap("permits@1", "users").has(key), false);
      } finally {
        release.resolve(true);
      }
    })
  );

export const sharedYield = (
  a: Awaited<ReturnType<typeof claimsOf>>,
  b: Awaited<ReturnType<typeof claimsOf>>,
  key: ReturnType<Copy["claims"]["claimKey"]>
) =>
  Effect.runPromise(
    Effect.gen(function* handover() {
      const called = Promise.withResolvers<true>();
      const release = Promise.withResolvers<true>();
      const services = yield* Effect.context<never>();
      const run = Effect.runPromiseWith(services);
      let requests = 0;
      let completions = 0;
      yield* a.claim(
        key,
        "overlap holder",
        ActivationIdSchema.make("overlap epoch"),
        async () => {
          requests += 1;
          called.resolve(true);
          await release.promise;
          await run(a.release(key, "overlap holder"));
          completions += 1;
        }
      );

      try {
        const one = yield* Effect.forkChild(b.yield(key), {
          startImmediately: true,
        });

        assert.ok(
          slotMap("claims@1", "yielding").get(key) instanceof Promise,
          "the returning copy shares a native handover Promise"
        );

        yield* Effect.promise(() => called.promise);

        const two = yield* Effect.forkChild(b.yield(key), {
          startImmediately: true,
        });

        yield* Fiber.interrupt(one);
        yield* Effect.promise(() => turn());
        assert.equal((yield* b.holderOf(key))?.holder, "overlap holder");
        assert.equal(requests, 1, "two askers invoke the old thunk only once");
        assert.equal(completions, 0);
        release.resolve(true);
        yield* Fiber.join(two);
        assert.equal(
          completions,
          1,
          "interrupting one waiter did not cancel the incumbent's thunk"
        );
        assert.equal(
          yield* b.holderOf(key),
          undefined,
          "holder dropped the claim"
        );
      } finally {
        release.resolve(true);
        yield* a.release(key, "overlap holder");
      }
    })
  );
