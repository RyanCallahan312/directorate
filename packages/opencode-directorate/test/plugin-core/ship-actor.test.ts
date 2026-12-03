// The live Ship actor over the fake OpenCode host: a render the host requests from inside an admission is answered by
// the actor's parallel `context` region while `progress` is still submitting; a reload in the middle of an automatic
// submission leaves both its intent and its outcome on disk and never resends the input; a ship is handed between two
// activations through Claims, one writer at a time; the actor's own watch, and its restore, reconcile what the host
// recorded unheard; the two regions never write over each other or bring a deleted ship back; a gap in the event
// stream is never lost to a busy ship; and a cancelled command or a reload stops at the right point. Every test runs on
// the harness's temporary state root and host storage, and none leaves a dead letter: each test checks the process's
// Mailroom count, besides the warning the Mailroom logs for each one.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { Deferred, Effect, Exit, Fiber, Schema, Scope } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import { shipClaim } from "../../src/platform/claims.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { inspection } from "../../src/platform/mailroom.ts";
import { noProvenance } from "../../src/workflow/ship/evidence.ts";
import { ShipState, StepSchema } from "../../src/workflow/ship/state.ts";
import {
  harness,
  present,
  reload,
  repo,
  sealOf,
  settled,
  testWorld,
  twoLocations,
} from "../harness.ts";
import type { Harness, SyntheticPrompt, SubmittedPrompt } from "../harness.ts";
import { expectWarnings, runPromise } from "../logs.ts";
import { useProcessClaims, writerCapabilities } from "../process-claims.ts";

const LIAISON = "directorate_liaison";

/** The process's dead letters before each test: every activation's Mailroom adds to one count. */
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

const FIXED_SOURCE = "export const a = 3\n";

/** The ship stored for `sessionID`, as Ship reads it. */
const shipOf = (sessionID: string) =>
  Schema.decodeUnknownSync(ShipState)(
    present(testWorld().storage.get(`ship:${sessionID}`))
  );

/** The stored record's raw fields, as the host keeps them. */
const RawShip = Schema.Struct({
  admitting: Schema.optional(Schema.Boolean),
  inbox: Schema.optional(Schema.Struct({ id: Schema.String })),
  status: Schema.String,
});

const rawOf = (sessionID: string) =>
  Schema.decodeUnknownSync(RawShip)(
    present(testWorld().storage.get(`ship:${sessionID}`))
  );

/** Who holds the ship's claim in the process-wide table, if anyone. */
const holderOf = (sessionID: string) =>
  runPromise(
    useProcessClaims((claims) =>
      claims.holderOf(shipClaim(SessionIdSchema.make(sessionID)))
    ).pipe(Effect.provide(writerCapabilities))
  );

/** Waits, in real time, until `check` holds; the actors finish their work in the background. */
const eventually = async (
  check: () => boolean | Promise<boolean>,
  what: string,
  tries = 400
): Promise<void> => {
  if (await check()) {
    return;
  }

  if (tries === 0) {
    assert.fail(`timed out waiting until ${what}`);
  }

  await delay(5);

  return eventually(check, what, tries - 1);
};

/** A ship whose Liaison reported one confirmed finding: its turn's end makes Ship send the fix continuation. */
const reportedShip = async (h: Harness) => {
  await h.createSession("lead", "build");
  await h.ship("--scope local");
  await h.deliver();
  await h.createSession("reviewer", LIAISON, "lead");

  const shipID = shipOf(h.S("lead")).id;

  const sealed = await h.call(
    "directorate_seal",
    { scope: "local", ship: shipID },
    LIAISON,
    "reviewer"
  );

  const seal = sealOf(sealed.content);
  await h.call("directorate_diff", { seal }, LIAISON, "reviewer");
  await h.call(
    "directorate_ledger_add",
    {
      consequence: "Infinity",
      evidence: ["src/a.ts:2"],
      kind: "defect",
      lens: "correctness",
      line: 2,
      path: "src/a.ts",
      quote: "export const div = (x: number, y: number) => x / y",
      seal,
      severity: "important",
      title: "Division by zero",
      trigger: "y=0",
    },
    "directorate_auditor",
    "scout"
  );
  await h.call(
    "directorate_ledger_verdict",
    {
      evidence: ["src/a.ts:2"],
      id: "F1",
      rationale: "division is unguarded",
      seal,
      verdict: "confirmed",
    },
    "directorate_compliance",
    "compliance"
  );
  await h.call("directorate_report", { seal }, LIAISON, "reviewer");

  return seal;
};

/** The text a model request carries for message `id`. */
const textIn = (
  messages: Awaited<ReturnType<Harness["modelContext"]>>,
  id: string
) =>
  messages
    .find((message) => message.id === id)
    ?.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");

test("a render the host requests from inside an automatic admission is answered while the submission is still in flight", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  await reportedShip(h);

  const seen: {
    readonly admitting: boolean | undefined;
    readonly rendered: string | undefined;
  }[] = [];

  // As a host that promotes the marker and assembles the next request before `synthetic` returns.
  h.duringAdmission(async (input: SubmittedPrompt | SyntheticPrompt) => {
    const item = present(
      testWorld().inbox.items.find(({ id }) => id === input.id)
    );

    testWorld().inbox.project(item);
    const { admitting } = rawOf(lead);
    const messages = await h.modelContext(lead);

    seen.push({ admitting, rendered: textIn(messages, String(input.id)) });
  });

  await h.finish();
  h.duringAdmission();

  assert.equal(h.synthetics.length, 1, "the continuation was sent once");
  assert.equal(seen.length, 1, "the host assembled one request mid-admission");

  const [during] = seen;

  // The intent was on disk and its outcome not yet: `progress` was still submitting when `context` answered.
  assert.equal(during?.admitting, true);
  assert.match(during?.rendered ?? "", /Fix all confirmed findings/u);

  // The submission's outcome kept the render the `context` region recorded meanwhile.
  const after = shipOf(lead);

  assert.equal(after.status, "waiting");
  assert.equal(after.admitting, undefined);
  assert.equal(after.plan?.rendered, true);
  assert.equal(after.inbox?.id, h.synthetics[0]?.id);
});

/**
 * Virtual time for the reload and watch tests: `load` builds an activation on the test clock and resolves once it has
 * booted and settled, `adjust` moves the clock on, and `settle` resolves once every activation is quiet again.
 */
const onTestClock = (
  body: (clock: {
    readonly adjust: (millis: number) => Promise<void>;
    readonly load: (dir: string, ids: string) => Promise<Harness>;
    readonly settle: () => Promise<void>;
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
          load: async (dir, ids) => {
            const loaded = await harness(dir, ids, run);
            await settled(adjust);

            return loaded;
          },
          settle: () => settled(adjust),
        })
      );
    }).pipe(Effect.provide(TestClock.layer()))
  );

test(
  "a reload in the middle of an automatic submission leaves its intent and outcome on disk, pauses on the uncertain input, and never resends it",
  { timeout: 20_000 },
  () =>
    onTestClock(async ({ adjust, load }) => {
      // The capped admission fails the terminal event's job with a typed timeout, never a defect; the job logs it.
      expectWarnings(
        /could not settle ship session execution: AdmissionTimedOut: OpenCode did not answer the admission within 20 seconds/u
      );

      const dir = repo();
      const h = await load(dir, "ship-actor-reload");
      const lead = h.S("lead");
      await reportedShip(h);

      const entered = Deferred.makeUnsafe<true>();
      const release = Deferred.makeUnsafe<true>();
      const intents: (boolean | undefined)[] = [];

      // A wedged host: it queued the marker, then never answers the admission.
      h.duringAdmission(async () => {
        intents.push(rawOf(lead).admitting);
        await runPromise(
          Deferred.succeed(entered, true).pipe(
            Effect.andThen(Deferred.await(release))
          )
        );
      });

      // The terminal event's job sends the continuation; it waits on the wedged admission, so it is not awaited.
      const finishing = h.finish();
      await runPromise(Deferred.await(entered));

      assert.deepEqual(
        intents,
        [true],
        "the intent was written before the send"
      );
      const marker = present(h.synthetics[0]).id;

      // The reload cannot finish while the admission is held; the admission's cap leaves it uncertain, and it can.
      const closing = runPromise(Scope.close(h.scope, Exit.void));
      await adjust(20_000);
      await closing;

      const outcome = shipOf(lead);

      assert.equal(outcome.status, "paused");
      assert.equal(outcome.admitting, undefined);
      assert.equal(outcome.inbox?.id, marker, "it still names the input");
      assert.match(
        outcome.reason,
        /could not confirm whether OpenCode queued/iu
      );

      const reloaded = await load(dir, "ship-actor-reload");
      h.duringAdmission();
      await runPromise(Deferred.succeed(release, true));

      // Neither the reload nor the ship's own watch resends it.
      await adjust(31_000);
      await reloaded.bus.emit({ data: {}, type: "test.flush" });
      await adjust(31_000);
      await reloaded.bus.emit({ data: {}, type: "test.flush" });

      // The old activation's last event was never handled: its consumer stopped with it.
      assert.equal(
        await Promise.race([
          finishing.then(() => "handled"),
          delay(10, "pending", { ref: false }),
        ]),
        "pending"
      );
      assert.equal(reloaded.synthetics.length, 0);
      assert.equal(reloaded.prompts.length, 0);
      assert.equal(shipOf(lead).status, "paused");
      assert.equal(shipOf(lead).inbox?.id, marker);

      await assert.rejects(
        reloaded.ship("resume"),
        new RegExp(`Cancel the exact queued ship input ${marker}`, "u")
      );
    })
);

test("a ship is handed between two activations on demand, one writer at a time", async () => {
  const { first, second } = await twoLocations(repo(), repo());
  const lead = first.S("lead");
  await first.createSession("lead", "build");
  await first.ship("");
  await first.deliver();

  const original = present(await holderOf(lead));

  // The other activation sends this ship a command (status only reads, so it is a resume the ship refuses): the first
  // hands it over, and the second reads it from storage.
  await assert.rejects(
    runPromise(
      present(second.commands.get("directorate-ship")).execute({
        delivery: "queue",
        prompt: { text: "resume" },
        sessionID: SessionIdSchema.make(lead),
      })
    ),
    /already active/u
  );

  const taken = present(await holderOf(lead));
  assert.notEqual(
    taken.epoch,
    original.epoch,
    "the second activation holds it"
  );

  // The ship's own activation takes it back to act on it, and its write lands once.
  await first.ship("pause");

  const back = present(await holderOf(lead));
  assert.equal(back.epoch, original.epoch);
  assert.equal(shipOf(lead).status, "paused");
  assert.match(shipOf(lead).reason, /Paused by the user/u);
});

test("an overlapping reload hands a running ship to the new activation, which drives it on", async () => {
  const dir = repo();
  const h = await harness(dir, "ship-actor-overlap");
  const lead = h.S("lead");
  await h.createSession("lead", "build");
  await h.ship("");

  const before = present(await holderOf(lead));
  const successor = await reload(h, true);

  // The new activation adopts this location's running ships: the old one hands this one over.
  await eventually(async () => {
    const holder = await holderOf(lead);

    return holder !== undefined && holder.epoch !== before.epoch;
  }, "the new activation holds the ship");

  const kickoff = present(successor.prompts.at(-1) ?? h.prompts.at(-1)).id;
  await successor.promote(
    present(testWorld().inbox.items.find(({ id }) => id === kickoff))
  );

  const after = present(await holderOf(lead));

  assert.notEqual(after.epoch, before.epoch);
  assert.equal(shipOf(lead).status, "active");
  assert.equal(shipOf(lead).inbox?.id, kickoff);
  assert.equal(h.prompts.length + successor.prompts.length, 1, "sent once");
});

test(
  "the ship's own watch reconciles a terminal callback the host never sent, once this instance's own callbacks are overdue",
  { timeout: 20_000 },
  () =>
    onTestClock(async ({ adjust, load, settle }) => {
      const dir = repo();
      const h = await load(dir, "ship-actor-watch");
      const lead = h.S("lead");
      await reportedShip(h);
      await h.finish();
      assert.equal(h.synthetics.length, 1);
      assert.match((await h.deliver()) ?? "", /Fix all confirmed findings/u);

      // The fix lands and its turn succeeds 21 seconds in; OpenCode never sends the terminal event.
      writeFileSync(path.join(dir, "src/a.ts"), FIXED_SOURCE);
      await adjust(21_000);
      h.projectOutcome("succeeded");

      // At 30 seconds the ship's own watch finds the turn too recent: this instance's own callback may be on its way.
      await adjust(9000);
      await settle();
      assert.equal(h.synthetics.length, 1);
      assert.equal(shipOf(lead).status, "active");

      // At 60 seconds it fires again: the callback is overdue, and the host's record moves the ship on.
      await adjust(30_000);
      await eventually(() => h.synthetics.length === 2, "the watch advanced");

      const recheck = shipOf(lead);

      assert.equal(recheck.rounds, 2);
      assert.ok(recheck.step && StepSchema.isAnyOf(["Recheck"])(recheck.step));
    })
);

test("the tap pulls the host's next event only once the one before was handled, by the ship and then the review", async () => {
  const h = await harness(repo());
  await reportedShip(h);

  const entered = Deferred.makeUnsafe<true>();
  const release = Deferred.makeUnsafe<true>();

  // The terminal event's job sends the continuation, held at its admission (which queues the marker, the next event).
  h.duringAdmission(() =>
    runPromise(
      Deferred.succeed(entered, true).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.asVoid
      )
    )
  );

  const finishing = h.finish();
  await runPromise(Deferred.await(entered));
  const next = h.bus.holdNext();

  assert.equal(
    await Promise.race([
      next.entered.then(() => "pulled"),
      delay(50, "waiting", { ref: false }),
    ]),
    "waiting",
    "nothing more is pulled while the ship handles the event"
  );

  h.duringAdmission();
  await runPromise(Deferred.succeed(release, true));
  await next.entered;
  next.release();
  await finishing;
  assert.equal(h.synthetics.length, 1);
});

test("a resume whose caller cancelled before its intent stops at the latch: nothing is written or sent, and the next resume proceeds", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  await h.createSession("lead", "build");
  await h.ship("");
  await h.deliver();
  await h.ship("pause");
  assert.equal(shipOf(lead).status, "paused");
  const prompts = h.prompts.length;

  const entered = Deferred.makeUnsafe<true>();
  const release = Deferred.makeUnsafe<true>();

  // The resume's job reads the session once it is admitted: hold that read while its caller goes away.
  h.beforeGet(async (sessionID) => {
    if (sessionID === lead) {
      h.beforeGet();
      await runPromise(
        Deferred.succeed(entered, true).pipe(
          Effect.andThen(Deferred.await(release))
        )
      );
    }
  });

  await runPromise(
    Effect.gen(function* cancelled() {
      const resuming = yield* Effect.forkChild(h.shipCommand("resume"));
      yield* Deferred.await(entered);

      // The interrupted caller sends the cancel at once, then waits for the job to end; only then is the read let go.
      const stopping = yield* Effect.forkChild(Fiber.interrupt(resuming));
      yield* Effect.promise(() => delay(20));
      yield* Deferred.succeed(release, true);
      yield* Fiber.join(stopping);
    })
  );

  assert.equal(h.prompts.length, prompts, "nothing was sent");
  assert.equal(shipOf(lead).status, "paused", "nothing was written");
  assert.equal(rawOf(lead).admitting, undefined, "no intent");

  await h.ship("resume");
  assert.equal(h.prompts.length, prompts + 1);
  assert.equal(shipOf(lead).status, "waiting");
});

test("a render whose write is held while the session is deleted never brings the deleted ship back", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  const key = `ship:${lead}`;
  await reportedShip(h);

  // The continuation is sent and its marker promoted; the model request that renders it has not been assembled yet.
  await h.finish();
  const marker = present(h.synthetics[0]).id;
  testWorld().inbox.project(
    present(testWorld().inbox.items.find(({ id }) => id === marker))
  );
  assert.equal(shipOf(lead).plan?.rendered, false);

  const entered = Deferred.makeUnsafe<true>();
  const release = Deferred.makeUnsafe<true>();

  // Hold the render's write of the plan's render, after it re-read the stored ship.
  h.beforeSet(async (written, value) => {
    if (
      written === key &&
      Schema.decodeUnknownSync(ShipState)(value).plan?.rendered
    ) {
      h.beforeSet();
      await runPromise(
        Deferred.succeed(entered, true).pipe(
          Effect.andThen(Deferred.await(release))
        )
      );
    }
  });

  const rendering = h.modelContext(lead);
  await runPromise(Deferred.await(entered));

  // The host deletes the session while the render's write is in flight.
  const deleting = h.deleteSession("lead");
  await delay(20);
  await runPromise(Deferred.succeed(release, true));
  await Promise.all([rendering, deleting]);

  assert.equal(
    testWorld().storage.has(key),
    false,
    "the deleted ship stays deleted"
  );
});

test(
  "a gap in the host's event stream while a watch job is in flight is reconciled once, as soon as that job ends",
  { timeout: 20_000 },
  () =>
    onTestClock(async ({ adjust, load, settle }) => {
      expectWarnings(/event stream/u);

      const dir = repo();
      const h = await load(dir, "ship-actor-gap");
      const lead = h.S("lead");
      await reportedShip(h);
      await h.finish();
      assert.match((await h.deliver()) ?? "", /Fix all confirmed findings/u);
      await settle();

      const entered = Deferred.makeUnsafe<true>();
      const release = Deferred.makeUnsafe<true>();

      // The watch's reconciliation reads the session's record: hold it there.
      h.beforeGet(async (sessionID) => {
        if (sessionID === lead) {
          h.beforeGet();
          await runPromise(
            Deferred.succeed(entered, true).pipe(
              Effect.andThen(Deferred.await(release))
            )
          );
        }
      });

      await adjust(30_000);
      await runPromise(Deferred.await(entered));

      // The host drops the event stream; the tap subscribes again after its backoff, and marks the gap meanwhile.
      h.bus.drop();
      await adjust(5000);
      await delay(50);

      // Each job of the ship reads its stored record once, first.
      const before = testWorld().storageReads.filter(
        (key) => key === `ship:${lead}`
      ).length;

      await runPromise(Deferred.succeed(release, true));
      await settle();

      assert.equal(
        testWorld().storageReads.filter((key) => key === `ship:${lead}`)
          .length - before,
        1,
        "exactly one reconciliation followed the watch job, for the gap"
      );
      assert.equal(h.synthetics.length, 1, "nothing was resent");
    })
);

test(
  "a running ship a prior boot drove reconciles from the host's record as soon as it is restored, without waiting for its watch",
  { timeout: 20_000 },
  () =>
    onTestClock(async ({ adjust, load }) => {
      const dir = repo();
      const h = await load(dir, "ship-actor-restore");
      const lead = h.S("lead");
      await reportedShip(h);
      await h.finish();
      assert.match((await h.deliver()) ?? "", /Fix all confirmed findings/u);

      // The fix lands and its turn succeeds while no instance listens.
      writeFileSync(path.join(dir, "src/a.ts"), FIXED_SOURCE);
      await runPromise(Scope.close(h.scope, Exit.void));
      await adjust(1000);
      h.projectOutcome("succeeded");

      // Booting adopts the ship, and its restore reconciles at once: the host's record moves it on, once.
      const reloaded = await load(dir, "ship-actor-restore");
      await eventually(
        () => reloaded.synthetics.length === 1,
        "the restored ship advanced"
      );

      const recheck = shipOf(lead);

      assert.equal(recheck.rounds, 2);
      assert.ok(recheck.step && StepSchema.isAnyOf(["Recheck"])(recheck.step));
      assert.equal(h.synthetics.length + reloaded.synthetics.length, 2);
    })
);

test("a render that stops the ship is not lost to a write the ship's job made from what it read before", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  const key = `ship:${lead}`;
  await reportedShip(h);
  await h.finish();

  const marker = present(
    testWorld().inbox.items.find(({ id }) => id === h.synthetics[0]?.id)
  );

  const entered = Deferred.makeUnsafe<true>();
  const release = Deferred.makeUnsafe<true>();

  // The marker's delivery: the ship's job records it, and that write is held.
  h.beforeSet(async (written, value) => {
    if (
      written === key &&
      Schema.decodeUnknownSync(ShipState)(value).inbox?.deliveredAt !==
        undefined
    ) {
      h.beforeSet();
      await runPromise(
        Deferred.succeed(entered, true).pipe(
          Effect.andThen(Deferred.await(release))
        )
      );
    }
  });

  const delivering = h.promote(marker);
  await runPromise(Deferred.await(entered));

  // Meanwhile the host assembles a request that lists the marker without the input it follows: no provenance.
  const rendering = present(h.hooks["session.context"])({
    agent: "build",
    messages: [
      {
        content: [{ text: "marker", type: "text" }],
        id: marker.id,
        role: "user",
      },
    ],
    sessionID: lead,
    system: [],
    tools: {},
  });

  await delay(20);
  await runPromise(Deferred.succeed(release, true));
  await Promise.all([delivering, rendering]);
  await eventually(() => shipOf(lead).status === "paused", "the ship stopped");

  assert.equal(shipOf(lead).reason, noProvenance);
  assert.equal(h.synthetics.length, 1, "nothing more was sent");
});

test("after a handover, the activation that gave the ship up renders through a fresh actor, never the one it stopped", async () => {
  const { first, second } = await twoLocations(repo(), repo());
  const lead = first.S("lead");
  await reportedShip(first);
  await first.finish();

  const marker = present(
    testWorld().inbox.items.find(({ id }) => id === first.synthetics[0]?.id)
  );

  testWorld().inbox.project(marker);

  const original = present(await holderOf(lead));

  // The other activation sends the ship a command it refuses: the first stops its actor and hands the claim over.
  await assert.rejects(
    runPromise(
      present(second.commands.get("directorate-ship")).execute({
        delivery: "queue",
        prompt: { text: "resume" },
        sessionID: SessionIdSchema.make(lead),
      })
    ),
    /queued ship input/u
  );
  assert.notEqual(present(await holderOf(lead)).epoch, original.epoch);

  // A model request in the ship's own activation renders the plan: it reached a live actor there, not the stopped one.
  const messages = await first.modelContext(lead);

  assert.match(
    textIn(messages, marker.id) ?? "",
    /Fix all confirmed findings/u
  );
  assert.equal(present(await holderOf(lead)).epoch, original.epoch);
  assert.equal(shipOf(lead).plan?.rendered, true);
});

test("a pause or stop whose caller cancelled stops at the latch: nothing is written or removed", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  await h.createSession("lead", "build");
  await h.ship("");
  await h.deliver();
  assert.equal(shipOf(lead).status, "active");

  /** Runs `command`, its caller going away while the job holds its read of the session. */
  const cancelledMidway = async (command: string) => {
    const entered = Deferred.makeUnsafe<true>();
    const release = Deferred.makeUnsafe<true>();

    // The command's job reads the session once it is admitted: hold that read while its caller goes away.
    h.beforeGet(async (sessionID) => {
      if (sessionID === lead) {
        h.beforeGet();
        await runPromise(
          Deferred.succeed(entered, true).pipe(
            Effect.andThen(Deferred.await(release))
          )
        );
      }
    });

    await runPromise(
      Effect.gen(function* cancelled() {
        const running = yield* Effect.forkChild(h.shipCommand(command));
        yield* Deferred.await(entered);

        // The interrupted caller sends the cancel at once, then waits for the job to end.
        const stopping = yield* Effect.forkChild(Fiber.interrupt(running));
        yield* Effect.promise(() => delay(20));
        yield* Deferred.succeed(release, true);
        yield* Fiber.join(stopping);
      })
    );
  };

  await cancelledMidway("pause");
  assert.equal(shipOf(lead).status, "active", "pause: nothing written");
  await cancelledMidway("stop");
  assert.equal(shipOf(lead).status, "active", "stop: nothing removed");

  await h.ship("pause");
  assert.equal(shipOf(lead).status, "paused");
});

test(
  "a reload while a manual prompt waits on a wedged host interrupts the send at once, storing an input that may be queued",
  { timeout: 20_000 },
  () =>
    onTestClock(async ({ load }) => {
      const dir = repo();
      const h = await load(dir, "ship-actor-manual-reload");
      const lead = h.S("lead");
      await h.createSession("lead", "build");
      await h.ship("");
      await h.deliver();
      await h.ship("pause");
      const prompts = h.prompts.length;

      const entered = Deferred.makeUnsafe<true>();

      // A wedged host: it queued the prompt, then never answers the admission.
      h.duringAdmission(async () => {
        await runPromise(
          Deferred.succeed(entered, true).pipe(Effect.andThen(Effect.never))
        );
      });

      const resuming = h
        .ship("resume")
        .then(() => "answered")
        .catch(() => "failed");

      await runPromise(Deferred.await(entered));
      const input = present(h.prompts[prompts]).id;

      // Closing the activation does not wait for the host: no time passes on the test clock.
      const closing = runPromise(Scope.close(h.scope, Exit.void));

      assert.equal(
        await Promise.race([
          closing.then(() => "closed"),
          delay(2000, "waiting", { ref: false }),
        ]),
        "closed"
      );
      assert.equal(await resuming, "failed");

      const outcome = shipOf(lead);

      assert.equal(outcome.status, "paused");
      assert.equal(outcome.admitting, undefined);
      assert.equal(outcome.inbox?.id, input, "it still names the input");
      assert.equal(h.prompts.length, prompts + 1, "sent once");
    })
);
