// Helpers for actor tests: a transition trace of an actor's system, its snapshots, and the dead letters it reports.
// Each helper forks its recorder into the surrounding Scope and returns a live view of what it has seen so far.
import assert from "node:assert/strict";

import { deadLetters, inspect, snapshots } from "@xstate/effect";
import { Effect, Stream } from "effect";
import type {
  AnyActorRef,
  EventRejection,
  Snapshot,
  SnapshotFrom,
} from "xstate";

import { MailroomTelemetry } from "../src/platform/mailroom.ts";

/** One transition an actor took: whether it was the traced actor (else a child), the event's type, and where it ended. */
export interface Step {
  readonly root: boolean;
  readonly event: string;
  readonly status: string;
  readonly value: string;
}

/** A snapshot's state value as JSON; empty for logic with no state value. */
const valueOf = (snapshot: Snapshot<unknown>) =>
  "value" in snapshot ? JSON.stringify(snapshot.value) : "";

/** Lets a forked recorder subscribe before the test acts. */
const settled = Effect.yieldNow;

/** Lets every forked recorder catch up with what the actors already published. */
export const drained = Effect.repeat(Effect.yieldNow, { times: 20 });

/**
 * Records every transition of `actor`'s system (the actor and its children) from now until the Scope closes. Unhandled
 * events appear too, with the state they left unchanged.
 */
export const recordTrace = (actor: AnyActorRef) =>
  Effect.gen(function* tracing() {
    const steps: Step[] = [];

    yield* inspect(actor).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event.type === "@xstate.transition") {
            steps.push({
              event: event.eventType,
              root: event.actorRef.sessionId === event.rootId,
              status: event.snapshot.status,
              value: valueOf(event.snapshot),
            });
          }
        })
      ),
      Effect.forkScoped
    );
    yield* settled;

    return steps;
  });

/** The traced actor's own transitions, as `event → value` lines. */
export const rootSteps = (steps: readonly Step[]) =>
  steps.flatMap((step) => (step.root ? [`${step.event} → ${step.value}`] : []));

/** Records each snapshot `actor` publishes from now until it stops or the Scope closes, starting with the current one. */
export const recordSnapshots = <TActor extends AnyActorRef>(actor: TActor) =>
  Effect.gen(function* recording() {
    const seen: SnapshotFrom<TActor>[] = [];

    yield* snapshots(actor).pipe(
      Stream.runForEach((snapshot) =>
        Effect.sync(() => {
          seen.push(snapshot);
        })
      ),
      Effect.forkScoped
    );
    yield* settled;

    return seen;
  });

/**
 * Watches `actor`'s system for dead letters from now until the Scope closes: `letters` is what it saw, and
 * `assertNone` fails the test with each rejected event's type and reason if there was any.
 */
export const watchDeadLetters = (actor: AnyActorRef) =>
  Effect.gen(function* watching() {
    const letters: EventRejection[] = [];

    yield* deadLetters(actor).pipe(
      Stream.runForEach((letter) =>
        Effect.sync(() => {
          letters.push(letter);
        })
      ),
      Effect.forkScoped
    );
    yield* settled;

    return {
      assertNone: Effect.sync(() =>
        assert.deepEqual(
          letters.map((letter) => `${letter.event.type} (${letter.reason})`),
          [],
          "the actor system reported dead letters"
        )
      ),
      letters,
    };
  });

/** Fails the test unless the Mailroom's actors delivered every event they were sent. */
export const assertNoDeadLetters = MailroomTelemetry.use((telemetry) =>
  telemetry.deadLetters.pipe(
    Effect.map((count) =>
      assert.equal(count, 0, "the Mailroom's actors reported dead letters")
    )
  )
);
