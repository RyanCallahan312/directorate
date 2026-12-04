import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { Effect, Exit, Schema, Tracer } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import {
  harness,
  present,
  repo,
  sealOf,
  secondsToSettle,
  settled,
  state,
} from "../harness.ts";
import type { Harness } from "../harness.ts";
import { expectWarnings, runPromise, testSignal } from "../logs.ts";

const ChildStates = Schema.fromJsonString(
  Schema.Struct({
    children: Schema.Array(Schema.Struct({ status: Schema.String })),
  })
);

const states = (seal: string) =>
  Schema.decodeSync(ChildStates)(
    readFileSync(path.join(state, seal, "seal.json"), "utf-8")
  ).children.map(({ status }) => status);

const openReview = async (h: Harness, owner: string, child: string) => {
  await h.createSession(owner, "directorate_liaison");

  const sealed = await h.call(
    "directorate_seal",
    { mode: "default", target: { kind: "local" } },
    "directorate_liaison",
    owner
  );

  const launch = {
    agent: "directorate_liaison",
    id: `launch-${child}`,
    input: {
      agent: "directorate_auditor",
      description: `review ${child}`,
      prompt: "seal: x\nquestion: q1",
    },
    sessionID: h.S(owner),
    tool: "subagent",
  };

  await present(h.hooks["tool.execute.before"])(launch);
  await h.createSession(
    child,
    launch.input.agent,
    owner,
    launch.input.description
  );
  const seal = sealOf(sealed.content);

  h.projectOutcome("started", child);
  assert.deepEqual(states(seal), ["running"]);

  return seal;
};

const observeTouched = (
  tracer: Tracer.Tracer,
  selected: (exit: Exit.Exit<unknown, unknown>) => void
) =>
  Tracer.make({
    context: tracer.context,
    span(options) {
      const span = tracer.span(options);

      if (options.name === "Directorate.sealsTouched") {
        const { end } = span;

        span.end = (time, exit) => {
          end.call(span, time, exit);
          selected(exit);
        };
      }

      return span;
    },
  });

test(
  "a failed Review share selects distinct named seals once, rejects malformed names, and leaves bystanders alone",
  { timeout: 15_000 },
  () =>
    runPromise(
      Effect.gen(function* reviewMiss() {
        yield* TestClock.setTime(Date.now());
        const context = yield* Effect.context<never>();
        const tracer = yield* Effect.tracer;
        const selected: unknown[] = [];
        let observed = Promise.withResolvers<true>();

        const watched = observeTouched(tracer, (exit) => {
          selected.push(Exit.isSuccess(exit) ? exit.value : exit);
          observed.resolve(true);
        });

        const run = <A, E>(effect: Effect.Effect<A, E>) =>
          runPromise(
            effect.pipe(
              Effect.provideService(Tracer.Tracer, watched),
              Effect.provideContext(context)
            )
          );

        const adjust = (duration: Duration.Input) =>
          run(TestClock.adjust(duration));

        const drain = () => settled(adjust, testSignal());

        yield* Effect.promise(async () => {
          const h = await harness(repo(), undefined, run);
          const left = await openReview(h, "owner-a", "child-a");
          const right = await openReview(h, "owner-b", "child-b");
          const bystander = await openReview(h, "owner-c", "child-c");

          assert.equal(
            new Set([left, right, bystander]).size,
            3,
            "the three reviews are distinct"
          );

          const miss = async (
            label: string,
            sessionID: string,
            parentID: string | undefined,
            ids: string[]
          ) => {
            // Make the live Review share fail before it writes or routes the event.
            expectWarnings(
              /the review's share of a session\.execution\.failed event failed[\s\S]*Invalid date/u
            );
            observed = Promise.withResolvers<true>();
            await h.bus.emit({
              created: Infinity,
              data: {
                error: { message: "bad packet epoch" },
                parentID,
                sessionID,
              },
              type: "session.execution.failed",
            });
            // A live receipt need not join the missed-share fiber.
            await secondsToSettle(observed.promise, adjust, 2);
            await drain();
            assert.deepEqual(selected.splice(0), [ids], label);
          };

          // No previous nonempty miss can owe a writer work when host history changes.
          await drain();

          for (const child of ["child-a", "child-b", "child-c"]) {
            h.projectOutcome("succeeded", child);
          }

          await miss(
            "a malformed parent invalidates the named packet",
            h.S("child-a"),
            "bad-parent-id",
            []
          );
          await miss(
            "a malformed session does not select a valid parent",
            "bad-session-id",
            h.S("owner-b"),
            []
          );
          await miss(
            "valid unbound names do not fan out",
            h.S("unknown"),
            h.S("unknown-parent"),
            []
          );
          assert.deepEqual(
            [states(left), states(right), states(bystander)],
            [["running"], ["running"], ["running"]]
          );

          await miss(
            "distinct child and parent reviews are selected in that order",
            h.S("child-a"),
            h.S("owner-b"),
            [left, right]
          );
          assert.deepEqual(
            [states(left), states(right), states(bystander)],
            [["completed"], ["completed"], ["running"]],
            "the live miss recovers each selected writer and no other Review"
          );

          await miss(
            "one child name finds its review",
            h.S("child-a"),
            undefined,
            [left]
          );
          await miss(
            "an unbound child does not hide its parent's review",
            h.S("unknown"),
            h.S("owner-b"),
            [right]
          );
          await miss(
            "two aliases to one review select it exactly once",
            h.S("child-a"),
            h.S("owner-a"),
            [left]
          );
        });
      }).pipe(Effect.provide(TestClock.layer()))
    )
);
