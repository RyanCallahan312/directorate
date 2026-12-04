import { afterEach, test } from "bun:test";
// The Ship actor's bounded waits (Invariant W; plan §8): no wait on plugin storage or on the review inside an
// uninterruptible region holds the actor's close. An attach writes its intent, asks the review to stamp the seal
// interruptibly, then writes its outcome; a stop between the two is repaired on restore by asking the review again (the
// stamp is idempotent and ordered after any stamp still on its way): the seal stamped for this ship joins the chain,
// one naming another ship pauses, and a review that does not answer is read from its record, or leaves the attach
// pending while its record names no ship yet. A
// plugin-storage write OpenCode holds is waited for at most its deadline: the job fails without assuming the write, the
// write still lands in order, and the next actor reads it. Each test runs the actor over a fake host whose storage and
// review the test holds, on the test clock, with every root in the harness's temporary directory.
import assert from "node:assert/strict";

import type { Plugin } from "@opencode/plugin/effect";
import {
  createEffectActor,
  createEffectLogic,
  sendAndAwait,
  waitFor,
} from "@xstate/effect";
import {
  Cause,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Schema,
  Scope,
  Semaphore,
} from "effect";
import type { Context } from "effect";
import { TestClock } from "effect/testing";
import { getMicrosteps, types } from "xstate";
import type { AnyStateMachine } from "xstate";

import { platformLayer } from "../../src/composition.ts";
import type { Platform } from "../../src/composition.ts";
import {
  MessageIdSchema,
  SessionIdSchema,
} from "../../src/platform/host-id.ts";
import {
  Host,
  Mailroom,
  processLock,
  RequestIdSchema,
  WriterCarryover,
} from "../../src/platform/platform.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { Records } from "../../src/records/records.ts";
import type { Revision, Writer } from "../../src/seal/door.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import type { SealId } from "../../src/seal/seal-id.ts";
import { ReviewDoor } from "../../src/seal/seal.ts";
import type { DoorReview } from "../../src/seal/seal.ts";
import { ShipIdSchema } from "../../src/workflow/review/ship-link.ts";
import { parseShipCommand } from "../../src/workflow/ship/command.ts";
import { ShipReplies } from "../../src/workflow/ship/desk.ts";
import { ShipIdentity } from "../../src/workflow/ship/effect/identity.ts";
import { inquired } from "../../src/workflow/ship/effect/inquire.ts";
import { ShipStamp } from "../../src/workflow/ship/effect/stamp.ts";
import { submitted } from "../../src/workflow/ship/effect/submitted.ts";
import {
  CommandTrigger,
  JobSchema,
  ReconcileTrigger,
} from "../../src/workflow/ship/job.ts";
import { shipCapabilities } from "../../src/workflow/ship/logic.ts";
import { shipMachine } from "../../src/workflow/ship/machine/machine.ts";
import { heldJobOf } from "../../src/workflow/ship/machine/selectors.ts";
import { shipRecovery } from "../../src/workflow/ship/office/recovery.ts";
import { registerWriters } from "../../src/workflow/ship/office/writers.ts";
import { ShipPrompt } from "../../src/workflow/ship/prompt.ts";
import type { Handover } from "../../src/workflow/ship/protocol.ts";
import { BootIdSchema } from "../../src/workflow/ship/run.ts";
import type { BootId } from "../../src/workflow/ship/run.ts";
import {
  admitting as markAdmitting,
  enqueued,
  paused,
  planned,
  ReviewStep,
  ShipState,
  startShip,
  toStored,
} from "../../src/workflow/ship/state.ts";
import {
  AttachIntent,
  ShipStore,
  ShipWriter,
} from "../../src/workflow/ship/storage.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { SessionNotFound, state as stateDir, stateConfig } from "../harness.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";
import { wallSleep } from "../wall-sleep.ts";

afterEach(verifyLogs);

const LEAD = SessionIdSchema.make("ses_bounds-lead");
const SHIP = ShipIdSchema.make("6f0c2b1e-3d4a-4c5b-9e8f-7a6b5c4d3e2f");
const OTHER = ShipIdSchema.make("0b7e2a1c-9d8f-4e6a-8c5b-3a2f1e0d9c8b");

/** Each test's seal: the state root is shared by the file's tests. */
let SEAL = SealIdSchema.make("directorate-20261128090000-b0a700");
let sealed = 0;

const SHIP_KEY = `ship:${LEAD}`;
const INTENT_KEY = `ship-attach:${LEAD}`;

/**
 * A host whose plugin storage the test can hold, key by key, and read; nothing else of it is reached. `hold(key)` holds
 * every later write of `key` until `release` is called.
 */
const fakeHost = (seen?: string, onSynthetic = () => {}) => {
  const values = new Map<string, Schema.Json>();
  const mutations: string[] = [];
  let held: { key: string; release: Deferred.Deferred<true> } | undefined;
  const entered = Deferred.makeUnsafe<true>();

  // SAFETY: the Ship actor reaches only the host's storage and location here.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: stateDir },
    session: {
      context: () => Effect.succeed(seen === undefined ? [] : [{ id: seen }]),
      get: () =>
        Effect.succeed({
          location: { directory: stateDir },
          time: { idle: DateTime.makeUnsafe(1) },
        }),
      synthetic: () => Effect.sync(onSynthetic),
      wait: () => Effect.void,
    },
    storage: {
      get: (key: string) => Effect.sync(() => structuredClone(values.get(key))),
      remove: (key: string) =>
        Effect.sync(() => {
          mutations.push(`remove:${key}`);
          values.delete(key);
        }),
      scan: () => Effect.succeed({ entries: [] }),
      set: (key: string, value: Schema.Json) =>
        Effect.suspend(() =>
          held?.key === key
            ? Deferred.succeed(entered, true).pipe(
                Effect.andThen(Deferred.await(held.release))
              )
            : Effect.void
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              mutations.push(`set:${key}`);
              values.set(key, structuredClone(value));
            })
          )
        ),
    },
  });

  return {
    entered,
    hold: (key: string) => {
      const release = Deferred.makeUnsafe<true>();
      held = { key, release };

      return release;
    },
    host,
    mutations,
    values,
  };
};

/**
 * The review's door runs one stamp at a time independently of its caller. `queued(n)` waits interruptibly before a
 * turn, `committing(n)` runs before the stamp, and `replying(n)` follows the save. `asked` counts even canceled asks.
 */
const doorReview = (
  queued: (n: number) => Effect.Effect<void>,
  committing: (n: number) => Effect.Effect<void> = () => Effect.void,
  replying: (n: number) => Effect.Effect<void> = () => Effect.void
) => {
  const asked: string[] = [];
  const permit = Semaphore.makeUnsafe(1);
  let services: Services | undefined;

  const reviewDoor = ReviewDoor.of({
    // SAFETY: the Ship desk uses only the door's `mutate`, through the review's ship stamp.
    ...(Object.create(null) as ReviewDoor["Service"]),
    mutate: <T extends Revision<unknown>, E, R>(
      seal: SealId,
      _writer: Writer,
      transition: (door: DoorReview) => Effect.Effect<T, E, R>
    ) =>
      Effect.gen(function* door() {
        const n = asked.push(seal);
        yield* queued(n);

        const turn = permit.withPermits(1)(
          Effect.gen(function* commit() {
            yield* committing(n);

            const store = yield* Records;
            const current = yield* store.load(seal).pipe(Effect.orDie);

            // SAFETY: the ship stamp's transition reads only the review's seal.
            const review = Object.assign(Object.create(null) as DoorReview, {
              seal: current,
            });

            const revised = yield* transition(review);

            if (revised.seal) {
              yield* store.save(revised.seal).pipe(Effect.orDie);
            }

            return revised.out;
          })
        );

        const built = yield* Effect.fromNullishOr(services).pipe(Effect.orDie);

        return yield* Fiber.join(
          yield* Effect.forkDetach(Effect.provideContext(turn, built))
        ).pipe(Effect.tap(() => replying(n)));
      }),
  });

  return {
    asked,
    door: reviewDoor,
    /** Hands the door the desk's services, once they are built. */
    over: (built: Services) => {
      services = built;
    },
  };
};

type Services = Context.Context<
  Host | Layer.Success<typeof shipCapabilities> | Platform
>;

/** Runs `body` with a Ship desk over `host` and the Review door, on the test clock, with a stored seal. */
const withDesk = (
  host: Plugin.Context,
  door: ReviewDoor["Service"],
  body: (services: Services) => Effect.Effect<void, unknown>
) =>
  runPromise(
    Effect.gen(function* desk() {
      sealed += 1;
      SEAL = SealIdSchema.make(
        `directorate-20261128090000-b0a7${sealed.toString(16).padStart(2, "0")}`
      );

      const services = yield* Layer.build(
        shipCapabilities.pipe(
          Layer.provideMerge(Layer.succeed(ReviewDoor, door)),
          Layer.provideMerge(Layer.succeed(Host, host)),
          Layer.provideMerge(platformLayer),
          Layer.provide(stateConfig)
        )
      );

      yield* Records.use((store) =>
        store.create(
          SEAL,
          store.saveBoth(
            bareSeal({ id: SEAL, ownerSession: LEAD }),
            emptyLedger
          )
        )
      ).pipe(Effect.provideContext(services));

      yield* body(services);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  );

/** A paused ship of the desk's location still at its first review, so a kickoff seal may join it. */
const pausedShip = (location: string, boot: BootId, pid: number) =>
  paused(
    startShip({
      boot,
      id: SHIP,
      location,
      pid,
      request: "",
      startedAt: EpochMillis.make(0),
      step: ReviewStep.make({}),
    }),
    "Paused by the user."
  );

const storedShip = (values: Map<string, Schema.Json>) =>
  Schema.decodeUnknownSync(ShipState)(values.get(SHIP_KEY));

test("Ship boot adopts local running writers after collecting every storage page", () => {
  const fake = fakeHost();
  const later = SessionIdSchema.make("ses_bounds-later");
  const laterKey = `ship:${later}`;
  const pausedKey = "ship:ses_paused";
  const foreignKey = "ship:ses_foreign";
  const corruptKey = "ship:ses_corrupt";
  const pages: (string | undefined)[] = [];
  const hydrated: string[] = [];

  const entries = (keys: readonly string[]) =>
    keys.map((key) => ({ key, value: fake.values.get(key) ?? null }));

  const host = {
    ...fake.host,
    storage: {
      ...fake.host.storage,
      get: (key: string) =>
        fake.host.storage.get(key).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (key.startsWith("ship:")) {
                assert.deepEqual(pages, [undefined, SHIP_KEY]);
                hydrated.push(key);
              }
            })
          )
        ),
      scan: ({
        after,
        prefix,
      }: Parameters<Plugin.Context["storage"]["scan"]>[0]) =>
        Effect.sync(() => {
          assert.equal(prefix, "ship:");
          pages.push(after);

          return after === undefined
            ? { entries: entries([SHIP_KEY, pausedKey]), next: SHIP_KEY }
            : { entries: entries([foreignKey, laterKey, corruptKey]) };
        }),
    },
  };

  const review = doorReview(() => Effect.void);

  return withDesk(host, review.door, (services) =>
    Effect.gen(function* boot() {
      const { run } = yield* ShipIdentity;
      const store = yield* ShipStore;
      const carryover = yield* WriterCarryover;
      const mailroom = yield* Mailroom;

      const ship = startShip({
        ...run,
        id: SHIP,
        request: "",
        startedAt: EpochMillis.make(0),
        step: ReviewStep.make({}),
      });

      fake.values.set(SHIP_KEY, toStored(ship));
      fake.values.set(laterKey, toStored(ship));
      fake.values.set(pausedKey, toStored(paused(ship, "paused")));
      fake.values.set(
        foreignKey,
        toStored(ShipState.make({ ...ship, location: "elsewhere" }))
      );
      fake.values.set(corruptKey, {});

      const writers = yield* registerWriters(store, carryover);
      yield* mailroom.resume;
      yield* shipRecovery(writers, store, carryover, mailroom).bootRunning;

      assert.deepEqual(hydrated.toSorted(), [SHIP_KEY, laterKey].toSorted());
      assert.deepEqual(
        new Set(yield* writers.actors.keys),
        new Set([LEAD, later])
      );
    }).pipe(Effect.provideContext(services))
  );
});

test("Ship write numbers count prompt intent and render writes, not attach intent or no-op render", () => {
  const id = MessageIdSchema.make("msg_numbered_write");

  const fake = fakeHost(undefined, () => {
    assert.equal(storedShip(fake.values).admitting, true, "intent before send");
  });

  const review = doorReview(() => Effect.void);

  return withDesk(fake.host, review.door, (services) =>
    Effect.gen(function* numbered() {
      review.over(services);
      const { run } = yield* ShipIdentity;
      const writer = yield* ShipWriter;
      const store = yield* ShipStore;
      const stamp = yield* ShipStamp;

      const ship = planned(
        enqueued(pausedShip(run.location, run.boot, run.pid), { id }, false),
        {
          id,
          origin: MessageIdSchema.make("msg_origin"),
          rendered: false,
          text: "Review",
        }
      );

      yield* writer.recordAttachIntent(LEAD, SEAL);
      yield* stamp.stamped(SEAL, SHIP);
      assert.equal(fake.values.has(INTENT_KEY), true);
      const { ship: missing } = yield* store.load(LEAD);
      assert.equal(missing, undefined);
      assert.deepEqual(yield* writer.link(LEAD, missing), Option.none());
      assert.equal(fake.values.has(INTENT_KEY), false);

      const submission = yield* createEffectActor(submitted, {
        input: {
          id,
          intent: ShipState.make({ ...ship, admitting: true }),
          job: JobSchema.make({
            inquired: false,
            kind: "internal",
            label: "write number",
            trigger: ReconcileTrigger.make({}),
          }),
          manual: false,
          sessionID: LEAD,
          submitted: ship,
          text: "Review",
        },
      });

      const done = yield* waitFor(
        submission,
        ({ status }) => status === "done"
      );

      assert.equal(done.status, "done");
      assert.ok(Option.isSome(done.output));
      assert.equal(
        (yield* writer.commitRender(LEAD, ship, false)).committed,
        undefined
      );
      const rendered = yield* writer.commitRender(LEAD, ship, true);

      assert.ok(rendered.committed, "the physical render writes a record");
      assert.ok(
        rendered.committed.version > done.output.value.version,
        "the render follows the prompt writes"
      );
      assert.deepEqual(yield* writer.commitRender(LEAD, ship, true), {
        storedPlanRendered: true,
      });
      yield* writer.recordAttachIntent(LEAD, SEAL);
      const linked = yield* writer.link(LEAD, ship);
      assert.ok(Option.isSome(linked));
      assert.ok(
        linked.value.version > rendered.committed.version,
        "the linked record follows the render"
      );
      assert.equal(linked.value.ship.plan?.rendered, true);
      assert.deepEqual(fake.mutations, [
        `set:${INTENT_KEY}`,
        `remove:${INTENT_KEY}`,
        `set:${SHIP_KEY}`,
        `set:${SHIP_KEY}`,
        `set:${SHIP_KEY}`,
        `set:${INTENT_KEY}`,
        `set:${SHIP_KEY}`,
        `remove:${INTENT_KEY}`,
      ]);
    }).pipe(Effect.scoped, Effect.provideContext(services))
  );
});

test("Ship deletion cannot remove a record while the render holds its write permit", () => {
  const fake = fakeHost();
  const review = doorReview(() => Effect.void);

  return withDesk(fake.host, review.door, (services) =>
    Effect.gen(function* renderBeforeDrop() {
      const { run } = yield* ShipIdentity;
      const writer = yield* ShipWriter;

      const ship = planned(
        startShip({
          boot: run.boot,
          id: SHIP,
          location: run.location,
          pid: run.pid,
          request: "",
          startedAt: EpochMillis.make(0),
          step: ReviewStep.make({}),
        }),
        {
          id: MessageIdSchema.make("msg_render"),
          origin: MessageIdSchema.make("msg_origin"),
          rendered: false,
          text: "Review",
        }
      );

      fake.values.set(SHIP_KEY, toStored(ship));

      const release = fake.hold(SHIP_KEY);

      const rendering = yield* Effect.forkChild(
        writer.commitRender(LEAD, ship, true)
      );

      yield* Deferred.await(fake.entered);

      const deleting = yield* Effect.forkChild(writer.drop(LEAD), {
        startImmediately: true,
      });

      yield* TestClock.adjust("1 millis");

      const beforeRelease = fake.values.has(SHIP_KEY);

      yield* Deferred.succeed(release, true);
      assert.equal((yield* Fiber.join(rendering)).storedPlanRendered, true);
      yield* Fiber.join(deleting);
      assert.equal(
        beforeRelease,
        true,
        "the held render still owns the record"
      );
      assert.equal(fake.values.has(SHIP_KEY), false, "the later removal wins");
    }).pipe(Effect.scoped, Effect.provideContext(services))
  );
});

const nothingHanded: Handover = { inbox: [], kinds: {} };

/** Starts a Ship actor for the stored ship in a Scope of its own, as the Office would, and that Scope. */
const startActor = (
  services: Services,
  values: Map<string, Schema.Json>,
  handed = nothingHanded
) =>
  Effect.gen(function* starting() {
    const { run } = yield* ShipIdentity;
    const raw = values.get(SHIP_KEY);
    const scope = yield* Scope.make();

    const ship =
      raw === undefined
        ? undefined
        : yield* Schema.decodeUnknownEffect(ShipState)(raw);

    const actor = yield* createEffectActor(shipMachine, {
      input: {
        attaching: values.has(INTENT_KEY),
        handed,
        owed: false,
        owned: raw !== undefined,
        run,
        sessionID: LEAD,
        ship,
      },
    }).pipe(Effect.provideService(Scope.Scope, scope));

    return { actor, scope };
  }).pipe(Effect.provideContext(services));

const deletionDuringWrite = (leaf: "attaching" | "attributing" | "proving") => {
  test(
    `deletion supersedes ${leaf} but its admitted write lands before the drop`,
    { timeout: 10_000 },
    () => {
      const marker = MessageIdSchema.make("msg_bounds-held");
      const fake = fakeHost(marker);

      const review = doorReview(() =>
        Effect.die("the interrupted attach must not stamp")
      );

      return withDesk(fake.host, review.door, (services) =>
        Effect.gen(function* deleteBehindWrite() {
          yield* TestClock.setTime(20_000);
          const replies = yield* ShipReplies;
          const { run } = yield* ShipIdentity;
          const heldId = RequestIdSchema.make(`held-${leaf}`);
          const deleteId = RequestIdSchema.make(`delete-${leaf}`);
          const heldReply = yield* replies.events.open(heldId);
          const deleteReply = yield* replies.hooks.open(deleteId);
          const base = pausedShip(run.location, run.boot, run.pid);
          const writeKey = leaf === "attaching" ? INTENT_KEY : SHIP_KEY;

          const ship =
            leaf === "attaching"
              ? base
              : markAdmitting(
                  planned(
                    enqueued(
                      startShip({
                        boot:
                          leaf === "attributing"
                            ? run.boot
                            : BootIdSchema.make("previous-boot"),
                        id: SHIP,
                        location: run.location,
                        pid: run.pid,
                        request: "",
                        startedAt: EpochMillis.make(0),
                        step: ReviewStep.make({}),
                      }),
                      { continuation: true, id: marker },
                      false
                    ),
                    {
                      id: marker,
                      origin: marker,
                      rendered: true,
                      text: "Review",
                    }
                  )
                );

          fake.values.set(SHIP_KEY, toStored(ship));
          const release = fake.hold(writeKey);

          const launched = yield* Effect.acquireRelease(
            startActor(services, fake.values, {
              inbox:
                leaf === "attaching"
                  ? []
                  : [
                      JobSchema.make({
                        inquired: false,
                        kind: "event",
                        label: "held reconciliation",
                        requestId: heldId,
                        trigger: ReconcileTrigger.make({}),
                      }),
                    ],
              kinds: {},
            }),
            ({ scope }) =>
              Deferred.succeed(release, true).pipe(
                Effect.andThen(Scope.close(scope, Exit.void))
              )
          );

          const { actor } = launched;

          if (leaf === "attaching") {
            yield* sendAndAwait(actor, {
              recheckOf: undefined,
              requestId: heldId,
              scope: undefined,
              seal: SEAL,
              ship: SHIP,
              type: "SEALED",
            });
          }

          yield* Deferred.await(fake.entered);
          const held = actor.getSnapshot();
          assert.ok(
            held.matches(`live.progress.preemptible.${leaf}`),
            JSON.stringify({ inputs: held.getInputs(), value: held.value })
          );
          assert.equal(heldJobOf(actor.getSnapshot())?.requestId, heldId);
          assert.equal(yield* Deferred.isDone(heldReply), false);

          const dropping = yield* sendAndAwait(actor, {
            requestId: deleteId,
            type: "DELETED",
          });

          assert.ok(dropping.matches({ live: { progress: "dropping" } }));
          assert.equal(heldJobOf(dropping)?.requestId, deleteId);
          assert.deepEqual(
            yield* Deferred.await(heldReply),
            Exit.succeed(true)
          );
          yield* TestClock.adjust("1 millis");
          assert.deepEqual([...fake.mutations], []);
          assert.equal(yield* Deferred.isDone(deleteReply), false);
          assert.deepEqual(fake.values.get(SHIP_KEY), toStored(ship));

          yield* Deferred.succeed(release, true);
          yield* waitFor(actor, (snapshot) => snapshot.matches("gone"));
          assert.deepEqual(
            yield* Deferred.await(deleteReply),
            Exit.succeed(true)
          );
          assert.deepEqual(fake.mutations, [
            `set:${writeKey}`,
            `remove:${INTENT_KEY}`,
            `remove:${SHIP_KEY}`,
          ]);
          assert.equal(fake.values.has(SHIP_KEY), false);
          assert.equal(fake.values.has(INTENT_KEY), false);
          assert.deepEqual(review.asked, []);
        }).pipe(Effect.scoped, Effect.provideContext(services))
      );
    }
  );
};

for (const leaf of ["attaching", "attributing", "proving"] as const) {
  deletionDuringWrite(leaf);
}

test(
  "a held replacement load failure aborts the live command without rejected events",
  { timeout: 10_000 },
  () => {
    const fake = fakeHost();
    const review = doorReview(() => Effect.void);

    return withDesk(fake.host, review.door, (services) =>
      Effect.gen(function* abortHeldCommand() {
        const { commands } = yield* ShipReplies;
        const { run } = yield* ShipIdentity;
        const entered = yield* Deferred.make<true>();
        const release = yield* Deferred.make<true>();
        const failure = new Error("held load failed");
        const requestId = RequestIdSchema.make("held-failure");
        const reply = yield* commands.open(requestId);

        const other = yield* commands.open(RequestIdSchema.make("other"));

        const machine = shipMachine.provide({
          actors: {
            load: createEffectLogic({
              effect: Deferred.succeed(entered, true).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.sleep("1 second")),
                Effect.andThen(Effect.fail(failure))
              ),
              schemas: { input: types<unknown>() },
            }),
          },
        });

        const actor = yield* createEffectActor(machine, {
          input: {
            attaching: false,
            handed: { inbox: [], kinds: {} },
            owed: false,
            owned: false,
            run,
            sessionID: LEAD,
          },
        });

        let rejected = 0;

        const subscription = actor.system.onRejectedEvent(() => {
          rejected += 1;
        });

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => subscription.unsubscribe())
        );

        const held = yield* sendAndAwait(actor, {
          attachments: false,
          command: parseShipCommand("pause"),
          requestId,
          type: "COMMAND",
        });

        yield* Deferred.await(entered);
        assert.equal(heldJobOf(held)?.requestId, requestId);
        const children = Object.keys(held.children);
        assert.deepEqual(children, ["ship.live.progress.loading:0"]);

        yield* Deferred.succeed(release, true);
        yield* TestClock.adjust("999 millis");
        assert.equal(yield* Deferred.isDone(reply), false);
        yield* TestClock.adjust("1 millis");
        assert.equal(
          yield* Deferred.isDone(reply),
          true,
          "the failed invoke answered its caller"
        );

        const result = yield* Deferred.await(reply);
        assert.ok(Exit.isFailure(result));
        assert.match(
          Cause.pretty(result.cause),
          /The ship's work failed unexpectedly/u
        );
        const rest = actor.getSnapshot();
        assert.ok(rest.matches({ live: { progress: "resting" } }));
        assert.equal(heldJobOf(rest), undefined);
        assert.equal(yield* Deferred.isDone(other), false);
        assert.equal(rejected, 0);

        const steps = getMicrosteps<AnyStateMachine>(machine, held, {
          actorId: "ship.live.progress.loading:0",
          error: failure,
          type: "xstate.error.actor",
        });

        assert.ok(
          steps.some((step) =>
            step[2].some(({ target }) =>
              target?.some(({ key }) => key === "aborting")
            )
          )
        );
      }).pipe(Effect.scoped, Effect.provideContext(services))
    );
  }
);

/** Stores the ship, then sends its actor the kickoff seal, as the Liaison's binding would. */
const sealedKickoff = (services: Services, values: Map<string, Schema.Json>) =>
  Effect.gen(function* kickoff() {
    const { run } = yield* ShipIdentity;

    values.set(SHIP_KEY, toStored(pausedShip(run.location, run.boot, run.pid)));

    const launched = yield* startActor(services, values);

    yield* sendAndAwait(launched.actor, {
      recheckOf: undefined,
      requestId: RequestIdSchema.make("kickoff"),
      scope: undefined,
      seal: SEAL,
      ship: SHIP,
      type: "SEALED",
    });

    return launched;
  }).pipe(Effect.provideContext(services));

/** A ship's stamp lands on the stored seal, as a review that committed it would. */
const reviewStamps = (services: Services, ship = SHIP) =>
  Records.use((store) =>
    store
      .load(SEAL)
      .pipe(Effect.flatMap((seal) => store.save(seal.withShip(ship))))
  ).pipe(Effect.provideContext(services));

/** The ship id the stored seal names. */
const stampOf = (services: Services) =>
  Records.use((store) => store.load(SEAL)).pipe(
    Effect.map((seal) => seal.ship),
    Effect.provideContext(services)
  );

/** Lets every fiber the last step woke run as far as it can. */
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 200 }));

/** Waits until the actor rests with nothing queued or due. */
const rests = (actor: Effect.Success<ReturnType<typeof startActor>>["actor"]) =>
  waitFor(
    actor,
    (snapshot) =>
      snapshot.matches({ live: { progress: "resting" } }) &&
      snapshot.context.inbox.length === 0 &&
      !snapshot.context.due.reconcile
  );

test(
  "an attach whose review never answers does not hold the actor's close; the restored ship asks the review again, and the seal joins the chain",
  { timeout: 10_000 },
  () => {
    const fake = fakeHost();
    const asked = Deferred.makeUnsafe<true>();

    // The first ask never reaches its turn; the next is answered.
    const review = doorReview((n) =>
      n === 1
        ? Deferred.succeed(asked, true).pipe(Effect.andThen(Effect.never))
        : Effect.void
    );

    return withDesk(fake.host, review.door, (services) =>
      Effect.gen(function* wedgedReview() {
        review.over(services);
        const { scope } = yield* sealedKickoff(services, fake.values);
        yield* Deferred.await(asked);

        // The intent was stored before the review was asked.
        assert.deepEqual(
          yield* Schema.decodeUnknownEffect(AttachIntent)(
            fake.values.get(INTENT_KEY)
          ),
          AttachIntent.make({ seal: SEAL })
        );

        // The close stops the ask at once: no time passes on the test clock.
        // The close runs on its own: a close the review held would never end, and only the wait for it is raced.
        const closing = yield* Effect.forkDetach(Scope.close(scope, Exit.void));

        assert.equal(
          yield* Effect.raceFirst(
            Fiber.await(closing).pipe(Effect.as("closed")),
            wallSleep(2000).pipe(Effect.as("held"))
          ),
          "closed",
          "the actor's close did not wait for the review's answer"
        );
        assert.deepEqual(storedShip(fake.values).chain, [], "nothing adopted");

        // The restored ship asks the review again: it stamps the seal now, which joins the chain.
        const restored = yield* startActor(services, fake.values);
        yield* rests(restored.actor);

        assert.deepEqual(storedShip(fake.values).chain, [SEAL]);
        assert.equal(storedShip(fake.values).status, "paused");
        assert.equal(yield* stampOf(services), SHIP);
        assert.equal(fake.values.has(INTENT_KEY), false, "the intent is gone");
        assert.equal(review.asked.length, 2, "asked once more, to decide");

        yield* Scope.close(restored.scope, Exit.void);
      })
    );
  }
);

test(
  "an attach whose seal names another ship pauses the restored ship with why, and leaves the seal as it is",
  { timeout: 10_000 },
  () => {
    expectWarnings(
      /could not recover ship in ses_bounds-lead: .*did not join it: it names another ship/u
    );

    const fake = fakeHost();
    const asked = Deferred.makeUnsafe<true>();

    const review = doorReview((n) =>
      n === 1
        ? Deferred.succeed(asked, true).pipe(Effect.andThen(Effect.never))
        : Effect.void
    );

    return withDesk(fake.host, review.door, (services) =>
      Effect.gen(function* otherShip() {
        review.over(services);
        const { scope } = yield* sealedKickoff(services, fake.values);
        yield* Deferred.await(asked);
        yield* Scope.close(scope, Exit.void);

        // Another ship's stamp landed meanwhile.
        yield* reviewStamps(services, OTHER);

        const restored = yield* startActor(services, fake.values);
        yield* rests(restored.actor);

        const ship = storedShip(fake.values);

        assert.deepEqual(
          ship.chain,
          [],
          "a stamp that names another ship never joins this ship's chain"
        );
        assert.match(ship.reason, /did not join it: it names another ship/u);
        assert.equal(yield* stampOf(services), OTHER, "never re-stamped");
        assert.equal(fake.values.has(INTENT_KEY), false, "the intent is gone");

        yield* Scope.close(restored.scope, Exit.void);
      })
    );
  }
);

test(
  "an attach whose review stamped but did not answer within its deadline is decided from the review's record: the seal joins the chain",
  { timeout: 10_000 },
  () => {
    const fake = fakeHost();
    const stamped = Deferred.makeUnsafe<true>();
    const repairing = Deferred.makeUnsafe<true>();

    const review = doorReview(
      (n) =>
        n === 2
          ? Deferred.succeed(repairing, true).pipe(Effect.andThen(Effect.never))
          : Effect.void,
      () => Effect.void,
      () => Deferred.succeed(stamped, true).pipe(Effect.andThen(Effect.never))
    );

    return withDesk(fake.host, review.door, (built) =>
      Effect.gen(function* lateAnswer() {
        review.over(built);
        const { actor, scope } = yield* sealedKickoff(built, fake.values);
        // The first ask commits but loses its reply; the repair never gets its turn.
        yield* Deferred.await(stamped);
        yield* TestClock.adjust("30 seconds");
        yield* Deferred.await(repairing);
        yield* TestClock.adjust("30 seconds");
        yield* rests(actor);

        assert.deepEqual(review.asked, [SEAL, SEAL]);
        assert.deepEqual(
          storedShip(fake.values).chain,
          [SEAL],
          "the attach a stop cut short is decided by the review: the ship joins it"
        );
        assert.equal(fake.values.has(INTENT_KEY), false);

        yield* Scope.close(scope, Exit.void);
      })
    );
  }
);

test(
  "a stamp that lands after its attach gave up is ordered before the repair's own ask: the seal joins the chain, and the ship is never left beside a review that names it",
  { timeout: 10_000 },
  () => {
    const fake = fakeHost();
    const committing = Deferred.makeUnsafe<true>();
    const late = Deferred.makeUnsafe<true>();

    // The attach's own stamp holds the review's turn past its deadline, then lands.
    const review = doorReview(
      () => Effect.void,
      (n) =>
        n === 1
          ? Deferred.succeed(committing, true).pipe(
              Effect.andThen(Deferred.await(late))
            )
          : Effect.void
    );

    return withDesk(fake.host, review.door, (services) =>
      Effect.gen(function* lateStamp() {
        review.over(services);
        const { actor, scope } = yield* sealedKickoff(services, fake.values);
        yield* Deferred.await(committing);

        // The attach gives up at its deadline; its repair asks the review, which is still on the first stamp.
        yield* TestClock.adjust("30 seconds");
        yield* settle;
        assert.equal(review.asked.length, 2, "the repair asked the review");
        assert.equal(yield* stampOf(services), undefined, "not stamped yet");

        // The late stamp lands; the repair's ask, ordered after it, finds the seal this ship's.
        yield* Deferred.succeed(late, true);
        yield* rests(actor);

        const ship = storedShip(fake.values);

        assert.equal(yield* stampOf(services), SHIP);
        assert.deepEqual(ship.chain, [SEAL], "the seal joined the chain");
        assert.doesNotMatch(ship.reason, /did not join/u);
        assert.equal(fake.values.has(INTENT_KEY), false);

        yield* Scope.close(scope, Exit.void);
      })
    );
  }
);

test(
  "a repair the review does not answer, whose seal names no ship yet, leaves the attach pending, and the watch asks again until the review decides",
  { timeout: 10_000 },
  () => {
    expectWarnings(
      /could not recover ship in ses_bounds-lead: StampUnanswered: The review did not record the ship within 30 seconds/u
    );

    const fake = fakeHost();
    const asked = Deferred.makeUnsafe<true>();
    const answer = Deferred.makeUnsafe<true>();

    // The first ask never reaches its turn; later ones wait until the review answers again.
    const review = doorReview((n) =>
      n === 1
        ? Deferred.succeed(asked, true).pipe(Effect.andThen(Effect.never))
        : Deferred.await(answer)
    );

    return withDesk(fake.host, review.door, (services) =>
      Effect.gen(function* undecided() {
        review.over(services);
        const { scope } = yield* sealedKickoff(services, fake.values);
        yield* Deferred.await(asked);
        yield* Scope.close(scope, Exit.void);

        const restored = yield* startActor(services, fake.values);
        yield* settle;

        // The repair gives up undecided: nothing is written, and the attach stays pending.
        yield* TestClock.adjust("30 seconds");
        yield* settle;

        assert.equal(storedShip(fake.values).reason, "Paused by the user.");
        assert.deepEqual(storedShip(fake.values).chain, []);
        assert.equal(fake.values.has(INTENT_KEY), true, "still pending");
        assert.equal(restored.actor.getSnapshot().context.attachPending, true);

        // The review answers again; the watch's next reconciliation asks it, and the seal joins.
        yield* Deferred.succeed(answer, true);
        yield* TestClock.adjust("30 seconds");
        yield* rests(restored.actor);

        assert.deepEqual(storedShip(fake.values).chain, [SEAL]);
        assert.equal(fake.values.has(INTENT_KEY), false);
        assert.equal(restored.actor.getSnapshot().context.attachPending, false);

        yield* Scope.close(restored.scope, Exit.void);
      })
    );
  }
);

test(
  "a plugin-storage write OpenCode holds fails its job at the deadline without being assumed, never holds the actor's close, and lands in order",
  { timeout: 10_000 },
  () => {
    expectWarnings(
      /could not associate seal with ship: .*plugin storage did not answer within 10 seconds/u
    );

    const fake = fakeHost();
    const review = doorReview(() => Effect.void);

    return withDesk(fake.host, review.door, (services) =>
      Effect.gen(function* wedgedStorage() {
        review.over(services);
        const permits = yield* processLock("ship");
        const release = fake.hold(SHIP_KEY);
        const { actor, scope } = yield* sealedKickoff(services, fake.values);
        yield* Deferred.await(fake.entered);

        // The deadline passes: the job fails, adopting nothing, and the actor rests again.
        yield* TestClock.adjust("10 seconds");
        yield* rests(actor);
        assert.equal(actor.getSnapshot().context.ship?.chain.length, 0);

        // The held write still owns the session's permit: no later write can land before it.
        assert.equal(yield* permits.size, 1);

        // The close does not wait for it either.
        yield* Scope.close(scope, Exit.void);

        // Once OpenCode answers, the write lands, and the attach's intent goes with it, in order.
        yield* Deferred.succeed(release, true);
        yield* Effect.yieldNow;

        while ((yield* permits.size) > 0) {
          yield* Effect.yieldNow;
        }

        assert.deepEqual(storedShip(fake.values).chain, [SEAL]);
        assert.equal(fake.values.has(INTENT_KEY), false);

        // The next actor reads what landed.
        const restored = yield* startActor(services, fake.values);
        yield* rests(restored.actor);
        assert.deepEqual(restored.actor.getSnapshot().context.ship?.chain, [
          SEAL,
        ]);

        yield* Scope.close(restored.scope, Exit.void);
      })
    );
  }
);

test("the attach intent is stored as one seal id under ship-attach:<session>", () => {
  const encoded = Schema.encodeSync(AttachIntent)(
    AttachIntent.make({ seal: SEAL })
  );

  assert.deepEqual(encoded, { seal: SEAL });
  assert.equal(
    Option.getOrUndefined(
      Schema.decodeUnknownOption(AttachIntent)({ extra: 1, seal: SEAL })
    )?.seal,
    SEAL
  );
});

test("an automatic admission OpenCode never answers fails typed at its 20-second cap, AdmissionTimedOut, never a defect: the ship reads it as uncertain", () => {
  const fake = fakeHost();
  const review = doorReview(() => Effect.void);

  return withDesk(fake.host, review.door, (services) =>
    Effect.gen(function* capped() {
      const prompt = yield* ShipPrompt.pipe(Effect.provideContext(services));
      const admitting = yield* Effect.forkChild(prompt.capped(Effect.never));

      yield* TestClock.adjust("20 seconds");

      const exit = yield* Fiber.await(admitting);

      assert.ok(Exit.isFailure(exit), "it failed");
      assert.equal(Cause.hasDies(exit.cause), false, "not a defect");
      assert.equal(
        Option.getOrUndefined(Cause.findErrorOption(exit.cause))?._tag,
        "AdmissionTimedOut"
      );
    })
  );
});

test("an unreadable history warns once and returns a served false Ship inquiry", () => {
  const { host: original } = fakeHost();
  const observations: string[] = [];

  const host = {
    ...original,
    session: {
      ...original.session,
      context: ({ sessionID }: { readonly sessionID: string }) =>
        Effect.suspend(() => {
          observations.push(sessionID);

          return Effect.fail(SessionNotFound.make({ sessionID }));
        }),
    },
  };

  const warnings: unknown[] = [];
  const failure = SessionNotFound.make({ sessionID: LEAD });

  expectWarnings(/could not check the ship's queued input/u);

  const observed = Logger.layer(
    [
      Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") {
          warnings.push(message);
        }
      }),
    ],
    { mergeWithExisting: true }
  );

  const review = doorReview(() => Effect.void);

  return withDesk(host, review.door, (services) =>
    Effect.gen(function* observeInquiry() {
      const { run } = yield* ShipIdentity;
      const id = MessageIdSchema.make("msg_inquiry_probe");

      const ship = enqueued(
        pausedShip(run.location, run.boot, run.pid),
        { id },
        false
      );

      const job = JobSchema.make({
        inquired: false,
        kind: "command",
        label: "pause",
        requestId: RequestIdSchema.make("inquiry-probe"),
        trigger: CommandTrigger.make({
          attachments: false,
          command: parseShipCommand("pause"),
        }),
      });

      const actor = yield* createEffectActor(inquired, {
        input: { at: EpochMillis.make(0), id, job, sessionID: LEAD, ship },
      });

      const done = yield* waitFor(actor, ({ status }) => status === "done");
      assert.equal(done.status, "done");
      assert.equal(done.output.input.job.requestId, job.requestId);
      assert.deepEqual(
        done.output.value,
        Option.some(false),
        "recoverable history failure must return Some(false)"
      );
      assert.deepEqual(observations, [LEAD]);
      assert.deepEqual(
        warnings,
        [["[directorate] could not check the ship's queued input", failure]],
        "one warning must retain the host failure"
      );
    }).pipe(
      Effect.scoped,
      Effect.provideContext(services),
      Effect.provide(observed)
    )
  );
});
