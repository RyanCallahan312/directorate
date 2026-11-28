// A reload with host events still queued in a Ship actor's inbox loses none of them: the stopping ship hands what it
// never took up (and a job it was still reading for) to the ship's next writer in the process, which takes it up first.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { Effect, Schema } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import { ShipState } from "../src/workflow/ship/state.ts";
import { harness, present, reload, repo, settled, storage } from "./harness.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const shipOf = (sessionID: string) =>
  Schema.decodeUnknownSync(ShipState)(
    present(storage.get(`ship:${sessionID}`))
  );

test(
  "a reload while a ship's job still reads and another event waits in its inbox hands both to the next activation's ship, which records them",
  { timeout: 30_000 },
  () =>
    runPromise(
      Effect.gen(function* handedOver() {
        yield* TestClock.setTime(Date.now());
        const context = yield* Effect.context<never>();

        const run = <A, E>(effect: Effect.Effect<A, E>) =>
          Effect.runPromiseWith(context)(effect);

        const adjust = (duration: Duration.Input) =>
          run(TestClock.adjust(duration));

        yield* Effect.promise(async () => {
          const h = await harness(repo(), "ship-handover", run);
          await settled(adjust);

          const lead = h.S("lead");

          await h.createSession("lead", "build");
          await h.ship("");
          await h.deliver();
          assert.equal(shipOf(lead).status, "active");

          // The ship's next read of its record is held: the job it starts stays busy reading.
          const held = Promise.withResolvers<null>();
          const reading = Promise.withResolvers<null>();
          let armed = true;

          h.beforeStorageGet(async (key) => {
            if (armed && key === `ship:${lead}`) {
              armed = false;
              reading.resolve(null);
              await held.promise;
            }
          });

          // A subagent's notice: the ship admits it and starts on it, its read held. The tap waits at most a hook's
          // deadline for it.
          const first = h.notice("first");

          assert.equal(
            await Promise.race([
              reading.promise.then(() => "reading"),
              delay(1000, "not reading"),
            ]),
            "reading",
            "the ship is reading for the first notice"
          );
          await adjust("10 seconds");
          const one = await first;

          // A second notice waits in the inbox behind it.
          const second = h.notice("second");
          await delay(20);
          await adjust("10 seconds");
          const two = await second;

          // The plugin reloads: the ship is stopped while it still reads (it waits at most 10 seconds for it).
          const reloading = reload(h);
          await delay(20);
          await adjust("10 seconds");

          const successor = await reloading;
          await settled(adjust);

          const notices = shipOf(lead).notices ?? {};

          assert.equal(
            notices[one.id],
            successor.S("first"),
            "the notice its job was reading for is recorded"
          );
          assert.equal(
            notices[two.id],
            successor.S("second"),
            "the notice that waited in its inbox is recorded"
          );

          held.resolve(null);
          h.beforeStorageGet();
        });
      }).pipe(Effect.provide(TestClock.layer()))
    )
);
