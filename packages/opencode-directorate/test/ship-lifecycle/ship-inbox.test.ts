import { afterEach, beforeEach, test } from "bun:test";
// Nothing waits behind a Ship job that should not (plan Machine 4; §2.3). `status` reads the committed record at once,
// even while a job holds the ship, and claims nothing. A host event the tap hands a busy ship is admitted at once into
// the actor's inbox: the tap's wait for its answer ends at the hook deadline, and the event is still applied, in turn,
// once the job ends. The session's deletion goes first: a job still reading gives way to it at once, and a job's write
// in flight lands before the record is removed. Every test runs on the harness's temporary state root and host storage
// and checks the process's dead-letter count.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

import {
  createEffectActor,
  createEffectLogic,
  sendAndAwait,
  waitFor,
} from "@xstate/effect";
import type { EffectActorOptions } from "@xstate/effect";
import { Deferred, Effect, Option, Predicate, Queue, Schema } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";
import {
  getInitialMicrosteps,
  getMicrosteps,
  initialTransition,
  isMachineSnapshot,
  transition,
  types,
} from "xstate";
import type {
  InputFrom,
  StateNode,
  StateValue,
  TransitionInspectionEvent,
} from "xstate";

import { shipClaim } from "../../src/platform/claims.ts";
import {
  MessageIdSchema,
  SessionIdSchema,
} from "../../src/platform/host-id.ts";
import { inspection } from "../../src/platform/mailroom.ts";
import { RequestIdSchema } from "../../src/platform/reply-channel.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { ShipIdSchema } from "../../src/workflow/review/ship-link.ts";
import {
  parseShipCommand,
  ShipCommandRefused,
  ShipElsewhere,
} from "../../src/workflow/ship/command.ts";
import { SubmitDecision } from "../../src/workflow/ship/decision.ts";
import { ShipDesk } from "../../src/workflow/ship/desk.ts";
import type { committed } from "../../src/workflow/ship/effect/committed.ts";
import type { inquired } from "../../src/workflow/ship/effect/inquire.ts";
import type { load } from "../../src/workflow/ship/effect/load.ts";
import { retainInvocations } from "../../src/workflow/ship/invocations.ts";
import {
  JobSchema,
  TriggerSchema,
  VerdictSchema,
} from "../../src/workflow/ship/job.ts";
import { shipMachine } from "../../src/workflow/ship/machine/machine.ts";
import {
  acceptedRequest,
  handover,
  heldJobOf,
  isBusy,
  isSubmitting,
} from "../../src/workflow/ship/machine/selectors.ts";
import {
  InvokeInputs,
  InvokeOutputs,
  WriteNumberSchema,
} from "../../src/workflow/ship/protocol.ts";
import { BootIdSchema } from "../../src/workflow/ship/run.ts";
import {
  delivered,
  enqueued,
  paused,
  ReviewStep,
  ShipState,
  startShip,
} from "../../src/workflow/ship/state.ts";
import { harness, present, repo, settled, testWorld } from "../harness.ts";
import type { Harness } from "../harness.ts";
import { runPromise } from "../logs.ts";
import {
  marker,
  origin,
  waiting,
  withPlan,
} from "../machine-routing/ship-fixture.ts";
import { useProcessClaims, writerCapabilities } from "../process-claims.ts";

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
    present(testWorld().storage.get(`ship:${sessionID}`))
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
    Promise.allSettled([promise]).then(() => "settled"),
    delay(millis, "pending", { ref: false }),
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

    assert.equal(
      testWorld().storage.has(`ship:${lead}`),
      false,
      "the record is removed"
    );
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
  assert.equal(
    testWorld().storage.has(key),
    true,
    "the write in flight is not cut off"
  );

  release.resolve(null);
  await Promise.all([pausing, deleting]);

  assert.equal(
    testWorld().storage.has(key),
    false,
    "the deletion followed the write"
  );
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

const invoke = <K extends keyof typeof InvokeInputs>(name: K) => ({
  input: InvokeInputs[name],
  output: InvokeOutputs[name],
});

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

test("Ship appends render rulings before Submit, drains them in FIFO, and answers new rulings while submitting", () =>
  runPromise(
    Effect.gen(function* verdictsDuringSubmit() {
      const decide = yield* Deferred.make<true>();
      const closing = yield* Deferred.make<true>();
      const replies: (typeof RequestIdSchema.Type)[] = [];

      const stale = ShipState.make({
        ...withPlan,
        boot: BootIdSchema.make("previous-boot"),
      });

      const submission = SubmitDecision.make({
        id: marker,
        intent: waiting,
        manual: true,
        submitted: waiting,
        text: "Submit after checking the pending renders.",
      });

      const machine = shipMachine.provide({
        actors: {
          ...routing.actors,
          decided: createEffectLogic({
            effect: ({ input: seen }) =>
              Deferred.await(decide).pipe(
                Effect.as({ input: seen, value: submission })
              ),
            schemas: invoke("decided"),
          }),
          load: createEffectLogic({
            effect: Effect.succeedSome({
              attaching: undefined,
              now: EpochMillis.make(0),
              owned: false,
              session: undefined,
              ship: undefined,
            }),
            schemas: invoke("load"),
          }),
          promoted: createEffectLogic({
            effect: ({ input: seen }) => {
              const hidden = seen.entries.length === 0;

              return Effect.succeed({
                input: seen,
                value: Option.some({
                  base: hidden ? withPlan : stale,
                  hidden,
                  promoted: true,
                  superseded: undefined,
                }),
              });
            },
            schemas: invoke("promoted"),
          }),
          replanned: createEffectLogic({
            effect: ({ input: seen }) =>
              Effect.succeed({ input: seen, value: Option.some(false) }),
            schemas: invoke("replanned"),
          }),
        },
      });

      const desk = ShipDesk.of({
        answerOnFailure: unexpectedReply,
        closing,
        finish: unexpectedReply,
        invocations: retainInvocations(),
        renderSettled: unexpectedReply,
        supersede: unexpectedReply,
        unrendered: (id) =>
          Effect.sync(() => {
            replies.push(id);
          }),
      });

      const begin = Effect.fnUntraced(function* begin(
        options: EffectActorOptions<typeof machine>
      ) {
        const actor = yield* createEffectActor(machine, options).pipe(
          Effect.provideService(ShipDesk, desk)
        );

        const completions = yield* Queue.unbounded<TransitionInspectionEvent>();

        const subscription = actor.inspect((event) => {
          if (
            event.type === "@xstate.transition" &&
            Predicate.hasProperty(event.actorRef, "address") &&
            event.actorRef.address === actor.address &&
            (event.eventType === "xstate.done.actor" ||
              event.eventType === "xstate.error.actor")
          ) {
            Queue.offerUnsafe(completions, event);
          }
        });

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => subscription.unsubscribe())
        );

        const entered = Effect.fnUntraced(function* entered(path: string) {
          const { eventType, snapshot } = yield* Queue.take(completions);
          assert.equal(eventType, "xstate.done.actor");
          assert.ok(
            isMachineSnapshot(snapshot) && snapshot.matches(path),
            `invoke completion must enter ${path}`
          );
        });

        // Inspection runs before enqueued actions; the next mailbox receipt observes them.
        const barrier = sendAndAwait(actor, { type: "RECONCILE" });

        return { actor, barrier, entered };
      });

      const render = Effect.fnUntraced(function* render(
        writer: Effect.Success<ReturnType<typeof begin>>,
        requestId: typeof RequestIdSchema.Type,
        replan: boolean
      ) {
        const checking = yield* sendAndAwait(writer.actor, {
          entries: replan
            ? [
                { id: origin, userTurn: true },
                { id: marker, userTurn: true },
              ]
            : [],
          requestId,
          type: "RENDER_PLAN",
        });

        assert.ok(checking.matches("live.context.checking"));

        if (replan) {
          yield* writer.entered("live.context.replanning");
        }

        yield* writer.entered("live.context.idle");

        return yield* writer.barrier;
      });

      const resumeWithRulings = Effect.fnUntraced(function* resumeWithRulings(
        writer: Effect.Success<ReturnType<typeof begin>>,
        rulings: readonly (typeof JobSchema.Type)[]
      ) {
        const persisted = writer.actor.getPersistedSnapshot();

        const snapshot = {
          ...persisted,
          context: { ...persisted.context, rulings: [...rulings] },
        };

        writer.actor.stop();

        return yield* begin({ snapshot });
      });

      const first = RequestIdSchema.make("before-submit-compacted");
      const second = RequestIdSchema.make("before-submit-stale");
      const original = yield* begin({ input });
      yield* sendAndAwait(original.actor, {
        attachments: false,
        command: parseShipCommand("review this change"),
        requestId: RequestIdSchema.make("submit"),
        type: "COMMAND",
      });
      yield* original.entered("live.progress.preemptible.deciding");

      const [prior] = (yield* render(original, first, false)).context.rulings;
      assert.ok(prior, "promoted must append a ruling before submission");
      assert.equal(prior.requestId, first);
      assert.ok(TriggerSchema.isAnyOf(["Rendered"])(prior.trigger));
      assert.ok(VerdictSchema.isAnyOf(["Unqueue"])(prior.trigger.verdict));

      const deciding = yield* render(original, second, true);
      const [, appended] = deciding.context.rulings;
      assert.ok(
        appended,
        "replanned must append without losing the prior ruling"
      );
      assert.equal(appended.requestId, second);
      assert.ok(TriggerSchema.isAnyOf(["Rendered"])(appended.trigger));
      assert.ok(VerdictSchema.isAnyOf(["Unplan"])(appended.trigger.verdict));
      assert.deepEqual(deciding.context.rulings, [prior, appended]);
      assert.deepEqual(
        replies,
        [],
        "queued rulings must not be answered before Submit"
      );

      // A live RENDER_PLAN always has a request ID. Seed the ID-less case in the reached deciding snapshot.
      const rulings = [
        prior,
        JobSchema.make({ ...prior, requestId: undefined }),
        appended,
      ];

      const writer = yield* resumeWithRulings(original, rulings);
      yield* Deferred.succeed(decide, true);
      yield* writer.entered("live.progress.submitting");
      const submitting = yield* writer.barrier;
      assert.ok(isSubmitting(submitting));
      assert.deepEqual(
        submitting.context.rulings,
        [],
        "Submit must clear the ruling queue"
      );
      assert.deepEqual(
        replies,
        [first, second],
        "Submit must answer only present request IDs in FIFO order"
      );

      // Submit clears the queue on entry. Seed an existing FIFO in that reached state to test preservation.
      const live = yield* resumeWithRulings(writer, rulings);
      const answered = [first, second];

      for (const registration of ["promoted", "replanned"] as const) {
        const request = RequestIdSchema.make(`in-submit-${registration}`);

        const after = yield* render(
          live,
          request,
          registration === "replanned"
        );

        answered.push(request);
        assert.ok(isSubmitting(after));
        assert.deepEqual(
          after.context.rulings,
          rulings,
          `${registration} must leave the submitting FIFO alone`
        );
        assert.deepEqual(
          replies,
          answered,
          `${registration} must answer immediately while submitting`
        );
      }
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));

test("Ship deletion supersedes exactly the preemptible busy leaves and queues behind protected work", () => {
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

  const isPreemptible = ({ leaf }: (typeof busy)[number]) =>
    leaf.path[2] === "preemptible";

  assert.ok(busy.some(isPreemptible), "the chart has interruptible work");
  assert.ok(
    busy.some((entry) => !isPreemptible(entry)),
    "the chart has protected work"
  );

  for (const entry of busy) {
    const { before, leaf } = entry;
    const [after, effects] = transition(shipMachine, before, deleted);

    const replies = effects.filter(
      (effect) => effect.kind === "action" && effect.type === "supersede"
    );

    assert.equal(after.context.accepted, deleted.requestId, leaf.id);

    if (isPreemptible(entry)) {
      assert.equal(
        replies.length,
        1,
        `[SP3a] deletion supersedes interruptible work: ${leaf.id}`
      );
      const reply = replies[0]?.args[0];

      assert.ok(isJobArgument(reply), leaf.id);
      assert.equal(reply.job.requestId, moved.requestId, leaf.id);
      assert.ok(after.matches({ live: { progress: "dropping" } }), leaf.id);
      assert.equal(heldJobOf(after)?.requestId, deleted.requestId, leaf.id);
      assert.deepEqual(after.context.inbox, [], leaf.id);
    } else {
      assert.equal(
        replies.length,
        0,
        `[SP3b] deletion queues behind protected work: ${leaf.id}`
      );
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
      assert.deepEqual(
        superseded,
        [moved.requestId],
        "the superseded reply belongs to the interrupted move"
      );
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
