// Nothing waits behind a Ship job that should not (plan Machine 4; §2.3). `status` reads the committed record at once,
// even while a job holds the ship, and claims nothing. A host event the tap hands a busy ship is admitted at once into
// the actor's inbox: the tap's wait for its answer ends at the hook deadline, and the event is still applied, in turn,
// once the job ends. The session's deletion goes first: a job still reading gives way to it at once, and a job's write
// in flight lands before the record is removed. Every test runs on the harness's temporary state root and host storage
// and checks the process's dead-letter count.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { Effect, Schema } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import { Claims, shipClaim } from "../src/platform/claims.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import { inspection } from "../src/platform/mailroom.ts";
import { ShipState } from "../src/workflow/ship/state.ts";
import { harness, present, repo, settled, storage } from "./harness.ts";
import type { Harness } from "./harness.ts";
import { runPromise } from "./logs.ts";

let lettersBefore = 0;

beforeEach(() => {
  lettersBefore = inspection().deadLetters;
});

afterEach(() => {
  assert.equal(
    inspection().deadLetters - lettersBefore,
    0,
    "the Ship actors reported dead letters"
  );
});

const shipOf = (sessionID: string) =>
  Schema.decodeUnknownSync(ShipState)(
    present(storage.get(`ship:${sessionID}`))
  );

const holderOf = (sessionID: string) =>
  runPromise(
    Claims.use((claims) =>
      claims.holderOf(shipClaim(SessionIdSchema.make(sessionID)))
    ).pipe(Effect.provide(Claims.layer))
  );

/** Whether `promise` settles within `millis` of real time. */
const settlesWithin = (promise: Promise<unknown>, millis = 500) =>
  Promise.race([
    promise.then(
      () => "settled",
      () => "settled"
    ),
    delay(millis, "pending"),
  ]);

/**
 * Holds the next read of the lead session's record (the read a command's job makes once it is admitted) until the
 * returned release is called; `entered` resolves once the read is held.
 */
const holdNextRead = (h: Harness) => {
  const lead = h.S("lead");
  const entered = Promise.withResolvers<null>();
  const release = Promise.withResolvers<null>();

  h.beforeGet(async (sessionID) => {
    if (sessionID === lead) {
      h.beforeGet();
      entered.resolve(null);
      await release.promise;
    }
  });

  return {
    entered: entered.promise,
    release: () => release.resolve(null),
  };
};

/** An active ship whose kickoff was delivered. */
const activeShip = async (h: Harness) => {
  await h.createSession("lead", "build");
  await h.ship("");
  await h.deliver();
  assert.equal(shipOf(h.S("lead")).status, "active");
};

/** Runs `body` with activations on the test clock: `load` builds one, `adjust` moves the clock. */
const onTestClock = (
  body: (clock: {
    readonly adjust: (duration: Duration.Input) => Promise<void>;
    readonly load: () => Promise<Harness>;
  }) => Promise<void>
) =>
  runPromise(
    Effect.gen(function* testClock() {
      yield* TestClock.setTime(Date.now());
      const context = yield* Effect.context<never>();

      const run = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.runPromiseWith(context)(effect);

      const adjust = (duration: Duration.Input) =>
        run(TestClock.adjust(duration));

      yield* Effect.tryPromise(() =>
        body({
          adjust,
          load: async () => {
            const loaded = await harness(repo(), "ship-inbox", run);
            await settled(adjust);

            return loaded;
          },
        })
      );
    }).pipe(Effect.provide(TestClock.layer()))
  );

test("status answers at once while a job holds the ship, reading the committed record, and claims nothing", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  await activeShip(h);
  const holder = await holderOf(lead);

  const held = holdNextRead(h);
  const forgetting = h.ship("forget msg_nothing");
  await held.entered;

  const status = h.ship("status");

  assert.equal(await settlesWithin(status), "settled", "status did not wait");
  await assert.rejects(status, /Directorate ship active/u);
  assert.deepEqual(await holderOf(lead), holder, "nothing changed hands");

  held.release();
  await assert.rejects(forgetting, /No undelivered ship input to forget/u);
});

test(
  "a host event a busy ship hears is admitted at once: the tap's wait ends at the hook deadline, and the event is applied once the job ends",
  { timeout: 20_000 },
  () =>
    onTestClock(async ({ adjust, load }) => {
      const h = await load();
      const lead = h.S("lead");
      await activeShip(h);

      const held = holdNextRead(h);
      const forgetting = h.ship("forget msg_nothing");
      await held.entered;

      const failing = h.bus.emit({
        data: { error: { message: "the turn broke" }, sessionID: lead },
        type: "session.execution.failed",
      });

      // The tap waits at most the hook deadline for the ship's answer, then goes on to the next event.
      await delay(20);
      assert.equal(await settlesWithin(failing, 50), "pending");
      await adjust(10_000);
      assert.equal(await settlesWithin(failing), "settled");
      assert.equal(shipOf(lead).status, "active", "not applied yet");

      // The job ends; the event queued in the ship's inbox is applied next.
      held.release();
      await assert.rejects(forgetting, /No undelivered ship input to forget/u);
      await settled(adjust);

      const after = shipOf(lead);

      assert.equal(after.status, "paused");
      assert.match(after.reason, /the turn broke/u);
    })
);

test("the session's deletion goes first: a job still reading gives way at once, its caller hears why, and the record is removed", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  await activeShip(h);

  const held = holdNextRead(h);

  try {
    // The read stays held: the deletion does not wait for it.
    await Promise.all([
      assert.rejects(h.ship("forget msg_nothing"), /The session was deleted/u),
      held.entered.then(() => h.deleteSession("lead")),
    ]);

    assert.equal(storage.has(`ship:${lead}`), false, "the record is removed");
  } finally {
    held.release();
  }
});

test("a deletion that arrives while a job's write is in flight lands once that write ends, removing the record", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  const key = `ship:${lead}`;
  await activeShip(h);

  const entered = Promise.withResolvers<null>();
  const release = Promise.withResolvers<null>();

  h.beforeSet(async (written) => {
    if (written === key) {
      h.beforeSet();
      entered.resolve(null);
      await release.promise;
    }
  });

  const pausing = h.ship("pause");
  await entered.promise;

  const deleting = h.deleteSession("lead");
  await delay(20);
  assert.equal(storage.has(key), true, "the write in flight is not cut off");

  release.resolve(null);
  await Promise.all([pausing, deleting]);

  assert.equal(storage.has(key), false, "the deletion followed the write");
});
