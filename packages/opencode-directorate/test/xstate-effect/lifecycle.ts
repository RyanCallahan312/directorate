import { afterEach, test } from "bun:test";
// Tripwires for the actor lifecycle the live Review and Ship machines rest on (plan §7, Phase 0 spikes 3 and 4, and the
// facts §2.3 cites): closing an actor's scope joins an uninterruptible invocation without delivering its result, a
// parallel `context` region answers a request while `progress` is blocked, `sendAndAwait` acknowledges only the
// synchronous transition, and spawned children are plain XState actors.
import assert from "node:assert/strict";

import {
  createEffectActor,
  createEffectLogic,
  EffectActor,
  sendAndAwait,
  setupEffect,
  waitFor,
} from "@xstate/effect";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Ref,
  Schema,
  Scope,
} from "effect";
import type { SnapshotFrom } from "xstate";
import { setup } from "xstate";

import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

class Journal extends Context.Service<
  Journal,
  {
    readonly started: Deferred.Deferred<true>;
    readonly release: Deferred.Deferred<true>;
    readonly committed: Ref.Ref<boolean>;
  }
>()("test/Journal") {}

// A commit that, once started, always finishes: an interruption waits for it.
const commit = createEffectLogic({
  effect: Journal.use(({ committed, release, started }) =>
    Deferred.succeed(started, true).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.andThen(Ref.set(committed, true)),
      Effect.as("receipt"),
      Effect.uninterruptible
    )
  ),
});

const committing = setupEffect({
  actors: { commit },
  schemas: {
    context: Schema.Struct({ receipt: Schema.String }),
    events: { COMMIT: Schema.Struct({}) },
  },
}).createMachine({
  context: { receipt: "" },
  initial: "idle",
  states: {
    adopted: {},
    committing: {
      invoke: {
        onDone: ({ context, event }) => ({
          context: { ...context, receipt: event.output },
          target: "adopted",
        }),
        src: "commit",
      },
    },
    idle: { on: { COMMIT: { target: "committing" } } },
  },
});

test("closing the actor's scope waits for an uninterruptible invocation to finish and delivers no onDone after the stop", async () => {
  await runPromise(
    Effect.gen(function* joined() {
      const journal = Journal.of({
        committed: yield* Ref.make(false),
        release: yield* Deferred.make<true>(),
        started: yield* Deferred.make<true>(),
      });

      const scope = yield* Scope.make();

      const actor = yield* createEffectActor(committing).pipe(
        Scope.provide(scope),
        Effect.provideService(Journal, journal)
      );

      const seen: string[] = [];

      actor.subscribe((s) => {
        seen.push(`${s.status}:${s.value}:${s.context.receipt}`);
      });

      yield* sendAndAwait(actor, { type: "COMMIT" });
      yield* Deferred.await(journal.started);

      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));

      // The close cannot finish while the commit is still inside its uninterruptible region.
      for (let turn = 0; turn < 20; turn += 1) {
        yield* Effect.yieldNow;
      }

      assert.equal(closing.pollUnsafe(), undefined);
      assert.equal(yield* Ref.get(journal.committed), false);

      yield* Deferred.succeed(journal.release, true);
      yield* Fiber.join(closing);

      // The side effect completed before the close returned, but the machine never adopted its output.
      assert.equal(yield* Ref.get(journal.committed), true);

      const after = actor.getSnapshot();

      assert.equal(after.status, "stopped");
      assert.equal(after.context.receipt, "");
      assert.ok(after.matches("committing"));
      assert.ok(seen.every((line) => !line.endsWith(":receipt")));
      assert.ok(seen.every((line) => !line.includes(":adopted:")));
    })
  );
});

class Replies extends Context.Service<
  Replies,
  { readonly settle: (requestId: string, plan: string) => Effect.Effect<void> }
>()("test/Replies") {}

class Gates extends Context.Service<
  Gates,
  {
    readonly submitting: Deferred.Deferred<true>;
    readonly barrier: Deferred.Deferred<true>;
  }
>()("test/Gates") {}

const submit = createEffectLogic({
  effect: Gates.use(({ barrier, submitting }) =>
    Deferred.succeed(submitting, true).pipe(
      Effect.andThen(Deferred.await(barrier)),
      Effect.as("sent")
    )
  ),
});

const render = createEffectLogic({
  effect: ({ input }) => Effect.succeed(`plan for ${input.requestId}`),
  schemas: { input: Schema.Struct({ requestId: Schema.String }) },
});

const RenderSchema = Schema.Struct({ requestId: Schema.String });

const ReplySchema = Schema.Struct({
  plan: Schema.String,
  requestId: Schema.String,
});

// Ship's `driving`: `progress` may block on a send while `context` keeps answering render requests.
const driving = setupEffect({
  actions: {
    reply: ({ plan, requestId }) =>
      Replies.use((replies) => replies.settle(requestId, plan)),
  },
  actors: { render, submit },
  schemas: {
    actions: { reply: { params: ReplySchema } },
    context: Schema.Struct({
      pending: Schema.String,
      rendered: Schema.Finite,
      sent: Schema.String,
    }),
    events: {
      RENDER_PLAN: RenderSchema,
      SUBMIT: Schema.Struct({}),
    },
  },
}).createMachine({
  context: { pending: "", rendered: 0, sent: "" },
  initial: "driving",
  states: {
    driving: {
      states: {
        context: {
          initial: "ready",
          states: {
            ready: {
              on: {
                RENDER_PLAN: ({ context, event }) => ({
                  context: { ...context, pending: event.requestId },
                  target: "rendering",
                }),
              },
            },
            rendering: {
              invoke: {
                input: ({ context }) => ({ requestId: context.pending }),
                onDone: ({ actions, context, event, self }, enq) => {
                  enq(actions.reply, {
                    plan: event.output,
                    requestId: context.pending,
                    self,
                  });

                  return {
                    context: {
                      ...context,
                      pending: "",
                      rendered: context.rendered + 1,
                    },
                    target: "ready",
                  };
                },
                src: "render",
              },
            },
          },
        },
        progress: {
          initial: "idle",
          states: {
            idle: { on: { SUBMIT: { target: "submitting" } } },
            submitted: {},
            submitting: {
              invoke: {
                onDone: ({ context, event }) => ({
                  context: { ...context, sent: event.output },
                  target: "submitted",
                }),
                src: "submit",
              },
            },
          },
        },
      },
      type: "parallel",
    },
  },
});

test("the parallel `context` region services RENDER_PLAN and completes its reply while `progress.submitting` is paused on a barrier", async () => {
  await runPromise(
    Effect.gen(function* reentrant() {
      const gates = Gates.of({
        barrier: yield* Deferred.make<true>(),
        submitting: yield* Deferred.make<true>(),
      });

      // The reply table lives outside the machine's context, keyed by request.
      const table = new Map<string, Deferred.Deferred<string>>();
      const reply = yield* Deferred.make<string>();

      table.set("r1", reply);

      const replies = Replies.of({
        settle: (requestId, plan) =>
          Effect.suspend(() => {
            const waiting = table.get(requestId);

            return waiting
              ? Deferred.succeed(waiting, plan).pipe(Effect.asVoid)
              : Effect.void;
          }),
      });

      yield* Effect.gen(function* run() {
        const actor = yield* createEffectActor(driving);

        yield* sendAndAwait(actor, { type: "SUBMIT" });
        yield* Deferred.await(gates.submitting);

        yield* sendAndAwait(actor, { requestId: "r1", type: "RENDER_PLAN" });

        // A bounded wait: a regression fails here instead of hanging the suite.
        assert.equal(
          yield* Deferred.await(reply).pipe(Effect.timeout("5 seconds")),
          "plan for r1"
        );

        const rendered = yield* waitFor(actor, (s) => s.context.rendered === 1);

        assert.ok(
          rendered.matches({
            driving: { context: "ready", progress: "submitting" },
          })
        );
        assert.equal(yield* Deferred.isDone(gates.barrier), false);

        yield* Deferred.succeed(gates.barrier, true);

        const sent = yield* waitFor(actor, (s) =>
          s.matches({ driving: { progress: "submitted" } })
        );

        assert.equal(sent.context.sent, "sent");
      }).pipe(
        Effect.scoped,
        Effect.provideService(Gates, gates),
        Effect.provideService(Replies, replies)
      );
    })
  );
});

class Effects extends Context.Service<
  Effects,
  {
    readonly finished: Ref.Ref<boolean>;
    readonly release: Deferred.Deferred<true>;
  }
>()("test/Effects") {}

const slow = createEffectLogic({
  effect: Effects.use(({ finished, release }) =>
    Deferred.await(release).pipe(Effect.andThen(Ref.set(finished, true)))
  ),
});

const acknowledging = setupEffect({
  actors: { slow },
  schemas: { events: { GO: Schema.Struct({}) } },
}).createMachine({
  initial: "idle",
  states: {
    done: {},
    idle: { on: { GO: { target: "working" } } },
    working: { invoke: { onDone: { target: "done" }, src: "slow" } },
  },
});

test("sendAndAwait resolves after the synchronous transition, not after the invocation it starts", async () => {
  await runPromise(
    Effect.gen(function* acknowledged() {
      const effects = Effects.of({
        finished: yield* Ref.make(false),
        release: yield* Deferred.make<true>(),
      });

      yield* Effect.gen(function* run() {
        const actor = yield* createEffectActor(acknowledging);
        const accepted = yield* sendAndAwait(actor, { type: "GO" });

        assert.equal(accepted.value, "working");
        assert.equal(yield* Ref.get(effects.finished), false);

        yield* Deferred.succeed(effects.release, true);
        yield* waitFor(actor, (s) => s.matches("done"));

        assert.equal(yield* Ref.get(effects.finished), true);
      }).pipe(Effect.scoped, Effect.provideService(Effects, effects));
    })
  );
});

const kid = setup({
  schemas: { events: { PING: Schema.toStandardSchemaV1(Schema.Struct({})) } },
}).createMachine({
  initial: "waiting",
  states: { pinged: {}, waiting: { on: { PING: { target: "pinged" } } } },
});

const parent = setupEffect({ actors: { kid } }).createMachine({
  entry: ({ actors }, enq) => {
    enq.spawn(actors.kid, { id: "kid" });
  },
});

test("a spawned child is a plain XState actor ref, not an EffectActor", async () => {
  await runPromise(
    Effect.gen(function* spawned() {
      const actor = yield* createEffectActor(parent);
      const child = actor.getSnapshot().children["kid"];

      assert.ok(Schema.is(Schema.instanceOf(EffectActor))(actor));
      assert.ok(child);
      assert.equal(Schema.is(Schema.instanceOf(EffectActor))(child), false);

      // The child processes its own mailbox, hosted beside the parent.
      child.send({ type: "PING" });

      yield* waitFor(child, (s: SnapshotFrom<typeof kid>) =>
        s.matches("pinged")
      );
    }).pipe(Effect.scoped)
  );
});
