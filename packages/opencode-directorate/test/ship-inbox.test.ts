// Nothing waits behind a Ship job that should not (plan Machine 4; §2.3). `status` reads the committed record at once,
// even while a job holds the ship, and claims nothing. A host event the tap hands a busy ship is admitted at once into
// the actor's inbox: the tap's wait for its answer ends at the hook deadline, and the event is still applied, in turn,
// once the job ends. The session's deletion goes first: a job still reading gives way to it at once, and a job's write
// in flight lands before the record is removed. Every test runs on the harness's temporary state root and host storage
// and checks the process's dead-letter count.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  createEffectActor,
  createEffectLogic,
  sendAndAwait,
  waitFor,
} from "@xstate/effect";
import { Deferred, Effect, Option, Schema } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";
import {
  getInitialMicrosteps,
  getMicrosteps,
  initialTransition,
  transition,
  types,
} from "xstate";
import type { InputFrom, StateNode, StateValue } from "xstate";

import { shipClaim } from "../src/platform/claims.ts";
import { MessageIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import { inspection } from "../src/platform/mailroom.ts";
import { RequestIdSchema } from "../src/platform/reply-channel.ts";
import { EpochMillis } from "../src/platform/stored.ts";
import { ShipIdSchema } from "../src/workflow/review/ship-link.ts";
import {
  parseShipCommand,
  ShipCommandRefused,
  ShipElsewhere,
} from "../src/workflow/ship/command.ts";
import type { committed } from "../src/workflow/ship/effect/committed.ts";
import type { inquired } from "../src/workflow/ship/effect/inquire.ts";
import type { load } from "../src/workflow/ship/effect/load.ts";
import { JobSchema } from "../src/workflow/ship/job.ts";
import { shipMachine } from "../src/workflow/ship/machine/machine.ts";
import {
  acceptedRequest,
  handover,
  heldJobOf,
  isBusy,
} from "../src/workflow/ship/machine/selectors.ts";
import { WriteNumberSchema } from "../src/workflow/ship/protocol.ts";
import { BootIdSchema } from "../src/workflow/ship/run.ts";
import {
  delivered,
  enqueued,
  paused,
  ReviewStep,
  ShipState,
  startShip,
} from "../src/workflow/ship/state.ts";
import { harness, present, repo, settled, storage } from "./harness.ts";
import type { Harness } from "./harness.ts";
import { runPromise } from "./logs.ts";
import { useProcessClaims, writerCapabilities } from "./process-claims.ts";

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
    useProcessClaims((claims) =>
      claims.holderOf(shipClaim(SessionIdSchema.make(sessionID)))
    ).pipe(Effect.provide(writerCapabilities))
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
      assert.rejects(h.ship("forget msg_nothing"), {
        message: "The session was deleted, and its ship with it.",
        name: ShipCommandRefused.name,
      }),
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

const input: InputFrom<typeof shipMachine> = {
  attaching: false,
  handed: { inbox: [], kinds: {} },
  owed: false,
  owned: false,
  run: { boot: BootIdSchema.make("inbox"), location: "/inbox", pid: 1 },
  sessionID: SessionIdSchema.make("ses_inbox"),
  ship: undefined,
};

const moved = {
  requestId: RequestIdSchema.make("moved"),
  type: "MOVED",
} as const;

const deleted = {
  requestId: RequestIdSchema.make("deleted"),
  type: "DELETED",
} as const;

const leafNodes = (node: StateNode): StateNode[] => {
  const children = Object.values(node.states);

  return children.length ? children.flatMap(leafNodes) : [node];
};

const stateValue = (path: readonly string[]): StateValue => {
  let state: StateValue = "";

  for (const key of path.toReversed()) {
    state = state ? { [key]: state } : key;
  }

  return state;
};

const edges = (steps: ReturnType<typeof getMicrosteps>) =>
  steps.flatMap((step) =>
    step[2].flatMap(({ source, target }) =>
      (target ?? []).map((node) => [source.key, node.key])
    )
  );

const parked = createEffectLogic({
  effect: Effect.never,
  schemas: { input: types<unknown>() },
});

const unexpectedReply = () => Effect.die("unexpected ship reply");

const isJobArgument = Schema.is(Schema.Struct({ job: JobSchema }));

const routing = {
  actions: {
    abort: unexpectedReply,
    done: unexpectedReply,
    refuse: unexpectedReply,
    supersede: unexpectedReply,
    unrendered: unexpectedReply,
  },
  actors: {
    attached: parked,
    attribution: parked,
    blocked: parked,
    checkpointed: parked,
    classified: parked,
    committed: parked,
    confirmed: parked,
    decided: parked,
    dropped: parked,
    inquired: parked,
    linked: parked,
    load: parked,
    probed: parked,
    promoted: parked,
    recovery: parked,
    renderCommitted: parked,
    repaired: parked,
    replanned: parked,
    submitted: parked,
  },
};

test("Ship deletion supersedes exactly the preemptible busy leaves and queues behind protected work", () => {
  const preemptible = [
    "attaching",
    "attributing",
    "blocking",
    "checkpointing",
    "classifying",
    "confirming",
    "deciding",
    "inquiring",
    "loading",
    "proving",
    "reconciling",
    "repairing",
  ];

  const protectedWork = ["committing", "dropping", "linking", "submitting"];
  const [initial] = initialTransition(shipMachine, input);
  const [held] = transition(shipMachine, initial, moved);
  const progress = shipMachine.getStateNodeById("ship.live.progress");

  const busy = leafNodes(progress).flatMap((leaf) => {
    const before = shipMachine.resolveState({
      context: held.context,
      value: {
        live: {
          context: "idle",
          progress: stateValue(leaf.path.slice(2)),
          watch: "armed",
        },
      },
    });

    return before.hasTag("busy") ? [{ before, leaf }] : [];
  });

  assert.deepEqual(
    busy.map(({ leaf }) => leaf.key).toSorted(),
    [...preemptible, ...protectedWork].toSorted()
  );

  for (const { before, leaf } of busy) {
    const [after, effects] = transition(shipMachine, before, deleted);

    const replies = effects.filter(
      (effect) => effect.kind === "action" && effect.type === "supersede"
    );

    assert.equal(after.context.accepted, deleted.requestId, leaf.id);

    if (preemptible.includes(leaf.key)) {
      assert.equal(replies.length, 1, leaf.id);
      const reply = replies[0]?.args[0];

      assert.ok(isJobArgument(reply), leaf.id);
      assert.equal(reply.job.requestId, moved.requestId, leaf.id);
      assert.ok(after.matches({ live: { progress: "dropping" } }), leaf.id);
      assert.equal(heldJobOf(after)?.requestId, deleted.requestId, leaf.id);
      assert.deepEqual(after.context.inbox, [], leaf.id);
    } else {
      assert.equal(replies.length, 0, leaf.id);
      assert.deepEqual(after.value, before.value, leaf.id);
      assert.equal(heldJobOf(after)?.requestId, moved.requestId, leaf.id);
      assert.equal(
        after.context.inbox.at(-1)?.requestId,
        deleted.requestId,
        leaf.id
      );
    }
  }
});

test("Ship handover owes reconciliation instead of replaying a job interrupted after loading", () => {
  const [initial] = initialTransition(shipMachine, input);
  const [loading] = transition(shipMachine, initial, moved);

  const writing = shipMachine.resolveState({
    context: loading.context,
    value: {
      live: { context: "idle", progress: "committing", watch: "armed" },
    },
  });

  assert.equal(acceptedRequest(writing), moved.requestId);
  assert.deepEqual(handover(writing), {
    owesReconcile: true,
    payload: { inbox: [], kinds: {} },
  });
});

test("Ship MOVED then DELETED witnesses abandoning and restore as well as the live reply and removal route", () =>
  runPromise(
    Effect.gen(function* witnessDeletion() {
      const entered = yield* Deferred.make<true>();
      const superseded: (string | undefined)[] = [];
      const dropped = yield* Deferred.make<true>();

      const machine = shipMachine.provide({
        actions: {
          ...routing.actions,
          supersede: ({ job }) =>
            Effect.sync(() => {
              superseded.push(job.requestId);
            }),
        },
        actors: {
          ...routing.actors,
          dropped: createEffectLogic({
            effect: Deferred.succeed(dropped, true).pipe(Effect.asVoid),
            schemas: { input: types<unknown>() },
          }),
          load: createEffectLogic({
            effect: Deferred.succeed(entered, true).pipe(
              Effect.andThen(Effect.never)
            ),
            schemas: { input: types<unknown>() },
          }),
        },
      });

      const actor = yield* createEffectActor(machine, { input });
      let rejected = 0;

      const subscription = actor.system.onRejectedEvent(() => {
        rejected += 1;
      });

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => subscription.unsubscribe())
      );
      assert.ok(
        edges(getInitialMicrosteps(machine, input)).some(
          ([from, to]) => from === "restore" && to === "absent"
        )
      );
      const reading = yield* sendAndAwait(actor, moved);
      yield* Deferred.await(entered);
      assert.ok(
        reading.matches({ live: { progress: { preemptible: "loading" } } })
      );
      const branches = edges(getMicrosteps(machine, reading, deleted));

      assert.deepEqual(branches.slice(-4), [
        ["preemptible", "abandoning"],
        ["abandoning", "restore"],
        ["restore", "absent"],
        ["resting", "dropping"],
      ]);
      const removing = yield* sendAndAwait(actor, deleted);
      assert.ok(removing.matches({ live: { progress: "dropping" } }));
      yield* Deferred.await(dropped);
      yield* waitFor(actor, (snapshot) => snapshot.matches("gone"));
      assert.deepEqual(superseded, [moved.requestId]);
      assert.equal(rejected, 0);
    }).pipe(Effect.scoped)
  ));

test("Ship routing replaces every registration and releases a held load into a typed inquiry on TestClock", () =>
  runPromise(
    Effect.gen(function* releaseLoad() {
      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();
      const inquiry = yield* Deferred.make<InputFrom<typeof inquired>>();
      const id = MessageIdSchema.make("msg_held");

      const ship = enqueued(
        startShip({
          ...input.run,
          id: ShipIdSchema.make("4a1b2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"),
          request: "",
          startedAt: EpochMillis.make(0),
          step: ReviewStep.make({}),
        }),
        { continuation: false, id },
        false
      );

      const machine = shipMachine.provide({
        ...routing,
        actors: {
          ...routing.actors,
          inquired: createEffectLogic({
            effect: ({ input: seen }) =>
              Deferred.succeed(inquiry, seen).pipe(
                Effect.andThen(Effect.never)
              ),
            schemas: { input: types<InputFrom<typeof inquired>>() },
          }),
          load: createEffectLogic({
            effect: Deferred.succeed(entered, true).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(Effect.sleep("1 second")),
              Effect.as(
                Option.some({
                  attaching: undefined,
                  now: EpochMillis.make(42),
                  owned: true,
                  session: undefined,
                  ship,
                })
              )
            ),
            schemas: { input: types<InputFrom<typeof load>>() },
          }),
        },
      });

      assert.deepEqual(
        Object.keys(routing.actors).toSorted(),
        Object.keys(shipMachine.sources.actors ?? {}).toSorted()
      );
      assert.deepEqual(
        Object.keys(routing.actions).toSorted(),
        Object.keys(shipMachine.sources.actions ?? {}).toSorted()
      );

      const actor = yield* createEffectActor(machine, { input });
      const requestId = RequestIdSchema.make("pause");

      const admitted = yield* sendAndAwait(actor, {
        attachments: false,
        command: parseShipCommand("pause"),
        requestId,
        type: "COMMAND",
      });

      assert.equal(acceptedRequest(admitted), requestId);
      assert.equal(isBusy(admitted), true);
      yield* Deferred.await(entered);
      yield* Deferred.succeed(release, true);
      yield* TestClock.adjust("999 millis");
      assert.equal(yield* Deferred.isDone(inquiry), false);
      yield* TestClock.adjust("1 millis");

      const seen = yield* Deferred.await(inquiry);
      const snapshot = actor.getSnapshot();

      assert.deepEqual(snapshot.getInputs(), {
        "ship.live.progress.inquiring": { at: 42, id, ship },
      });
      assert.equal(
        Object.hasOwn(snapshot.context, "now"),
        false,
        "the load's clock sample belongs to the inquiry, not the writer"
      );
      assert.equal(seen.id, id);
      assert.equal(seen.job.requestId, requestId);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));

test("Ship keeps the checked command's agent restriction across a numbered inquiry write", () =>
  runPromise(
    Effect.gen(function* keepCommandEvidence() {
      const id = MessageIdSchema.make("msg_agent_inquiry");
      const requestId = RequestIdSchema.make("resume-as-agent");
      const at = EpochMillis.make(42);

      const ship = paused(
        enqueued(
          startShip({
            ...input.run,
            id: ShipIdSchema.make("4a1b2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"),
            request: "",
            startedAt: EpochMillis.make(0),
            step: ReviewStep.make({}),
          }),
          { continuation: false, id },
          false
        ),
        "Paused before delivery."
      );

      const written = delivered(ship, id, at);
      const done = yield* Deferred.make<string>();

      const machine = shipMachine.provide({
        actions: {
          ...routing.actions,
          refuse: ({ job, refusal }) => {
            assert.equal(job.requestId, requestId);
            assert.equal(job.inquired, true);
            assert.ok(refusal instanceof ShipElsewhere);

            return Deferred.succeed(done, "refused").pipe(Effect.asVoid);
          },
        },
        actors: {
          ...routing.actors,
          committed: createEffectLogic({
            effect: ({ input: proposal }) => {
              assert.equal(proposal.job.requestId, requestId);
              assert.equal(proposal.answer, false);
              assert.deepEqual(proposal.write, written);

              return Effect.succeedSome({
                owned: true,
                ship: written,
                version: WriteNumberSchema.make(1),
              });
            },
            schemas: { input: types<InputFrom<typeof committed>>() },
          }),
          decided: createEffectLogic({
            effect: Deferred.succeed(done, "deciding").pipe(
              Effect.andThen(Effect.never)
            ),
            schemas: { input: types<unknown>() },
          }),
          inquired: createEffectLogic({
            effect: ({ input: read }) =>
              Effect.succeed({ input: read, value: Option.some(true) }),
            schemas: { input: types<InputFrom<typeof inquired>>() },
          }),
          load: createEffectLogic({
            effect: () =>
              Effect.succeedSome({
                attaching: undefined,
                now: at,
                owned: true,
                session: { elsewhere: false, fromAgent: true },
                ship,
              }),
            schemas: { input: types<InputFrom<typeof load>>() },
          }),
        },
      });

      const actor = yield* createEffectActor(machine, { input });

      yield* sendAndAwait(actor, {
        attachments: false,
        command: parseShipCommand("resume"),
        requestId,
        type: "COMMAND",
      });
      assert.equal(yield* Deferred.await(done), "refused");
      assert.equal(heldJobOf(actor.getSnapshot()), undefined);
    }).pipe(Effect.scoped)
  ));

const TERMINAL_AT = 17;
const READ_AT = 63;

const terminalEvent = {
  at: TERMINAL_AT,
  reason: undefined,
  requestId: RequestIdSchema.make("terminal-time"),
  type: "TERMINAL",
} as const;

const clockRoutes = [
  {
    at: TERMINAL_AT,
    boot: input.run.boot,
    event: terminalEvent,
    label: "same-boot terminal uses its callback time",
    state: "attributing",
  },
  {
    at: READ_AT,
    boot: BootIdSchema.make("prior-boot"),
    event: terminalEvent,
    label: "prior-boot terminal uses the load time",
    state: "reconciling",
  },
  {
    at: READ_AT,
    boot: input.run.boot,
    event: { type: "RECONCILE" },
    label: "ordinary reconciliation uses the load time",
    state: "reconciling",
  },
] as const;

for (const route of clockRoutes) {
  test(`Ship clock routing: ${route.label}`, () =>
    runPromise(
      Effect.gen(function* clockRoute() {
        const id = MessageIdSchema.make("msg_ship-clock");

        const ship = delivered(
          enqueued(
            startShip({
              ...input.run,
              boot: route.boot,
              id: ShipIdSchema.make("4a1b2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"),
              request: "",
              startedAt: EpochMillis.make(0),
              step: ReviewStep.make({}),
            }),
            { continuation: false, id },
            false
          ),
          id,
          EpochMillis.make(5)
        );

        const machine = shipMachine.provide({
          ...routing,
          actors: {
            ...routing.actors,
            load: createEffectLogic({
              effect: () =>
                Effect.succeedSome({
                  attaching: undefined,
                  now: EpochMillis.make(READ_AT),
                  owned: true,
                  session: undefined,
                  ship,
                }),
              schemas: { input: types<InputFrom<typeof load>>() },
            }),
          },
        });

        const actor = yield* createEffectActor(machine, { input });

        yield* sendAndAwait(actor, route.event);

        const routed = yield* waitFor(actor, (snapshot) =>
          snapshot.matches({ live: { progress: { preemptible: route.state } } })
        );

        const stateInput =
          routed.getInputs()[`ship.live.progress.${route.state}`];

        assert.ok(Schema.is(Schema.Struct({ at: EpochMillis }))(stateInput));
        assert.equal(stateInput.at, route.at, route.label);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    ));
}
