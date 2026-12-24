import { afterEach, describe, test } from "bun:test";
// Settling from the host through the Review door, over a fake host and a fake door: what a look commits, that each end
// is checked again inside the door, and that directorate_wait's looks repeat every 15 seconds on the Effect clock. Which
// record settles which run is decided in test/pure-platform/dispatch-host-settlement.ts.
import assert from "node:assert/strict";

import type { Plugin } from "@opencode/plugin/effect";
import { fromPartial } from "@total-typescript/shoehorn";
import { Struct, DateTime, Effect, Fiber, Layer, Ref } from "effect";
import { TestClock } from "effect/testing";

import {
  keepSettlingFromHost,
  settleFromHost,
} from "../../src/dispatch/reconcile.ts";
import { Dispatch } from "../../src/dispatch/run.ts";
import {
  CallIdSchema,
  MessageIdSchema,
  SessionIdSchema,
} from "../../src/platform/host-id.ts";
import { Host } from "../../src/platform/platform.ts";
import { SealNotFound } from "../../src/records/record-errors.ts";
import type { Revision, Writer } from "../../src/seal/door.ts";
import type { Seal } from "../../src/seal/record.ts";
import type { SealId } from "../../src/seal/seal-id.ts";
import { ReviewDoor } from "../../src/seal/seal.ts";
import type { DoorReview } from "../../src/seal/sessions.ts";
import { SessionNotFound } from "../blackbox/doubles.ts";
import { bareSeal } from "../fixtures.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const T0 = DateTime.makeUnsafe("2026-03-03T09:00:00.000Z");
const LEAD = SessionIdSchema.make("ses_lead");
const A = SessionIdSchema.make("ses_a");

const at = (seconds: number) => DateTime.add(T0, { seconds });

const running = new Dispatch({
  agent: "directorate_auditor",
  call: CallIdSchema.make("c1"),
  prompt: "question: q",
  session: A,
  startedAt: T0,
  status: "running",
});

const completed = new Dispatch(
  Struct.assign(running, { endedAt: at(2), status: "completed" } as const)
);

const review = bareSeal({ children: [running], ownerSession: LEAD });

/** The host's record of a session's last execution, `busy` and `idle` in seconds after T0. */
interface HostRecord {
  readonly busy?: number;
  readonly idle?: number;
  readonly parentID?: string;
}

const ENDED: HostRecord = { busy: 1, idle: 2 };

/**
 * A host holding `records` by session, and a Review door over one stored seal: each transition sees the seal it
 * stores, and the seal it returns is committed. `fails` makes every commit fail.
 */
const setup = (stored: Seal, o: { fails?: boolean } = {}) => {
  const records = new Map<string, HostRecord>();
  const commits: Seal[] = [];

  // SAFETY: reading a host end reaches only session.get.
  const host = fromPartial<Plugin.Context>({
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.suspend(() => {
          const record = records.get(sessionID);

          return record
            ? Effect.succeed({
                id: sessionID,
                outcome: "succeeded",
                parentID: record.parentID ?? LEAD,
                time: {
                  busy: record.busy === undefined ? undefined : at(record.busy),
                  idle: record.idle === undefined ? undefined : at(record.idle),
                },
              })
            : Effect.fail(SessionNotFound.make({ sessionID }));
        }),
    },
  });

  const mutate = Effect.fnUntraced(function* commitThrough<
    T extends Revision<unknown>,
    E,
    R,
  >(
    _sealId: SealId,
    _writer: Writer,
    transition: (r: DoorReview) => Effect.Effect<T, E, R>
  ) {
    if (o.fails === true) {
      return yield* new SealNotFound({ id: stored.id });
    }

    // SAFETY: settling reads only the review's seal.
    const revision = yield* transition({
      seal: stored,
      checkpoint: () => Effect.never,
      ledger: Effect.never,
    });

    if (revision.seal) {
      commits.push(revision.seal);
    }

    return revision.out;
  });

  const layer = Layer.mergeAll(
    Layer.succeed(Host, host),
    // SAFETY: settling calls mutate with a background writer and a transition that cannot fail.
    Layer.mock(ReviewDoor, {
      mutate,
    })
  );

  return { commits, layer, records };
};

const run = async <A, E>(
  effect: Effect.Effect<A, E, Host | ReviewDoor>,
  layer: Layer.Layer<Host | ReviewDoor>
) => await runPromise(effect.pipe(Effect.provide([layer, TestClock.layer()])));

describe("settleFromHost", () => {
  test("a fresh run the host ended", async () => {
    const { commits, layer, records } = setup(review);
    records.set(A, ENDED);

    assert.deepEqual(await run(settleFromHost(review), layer), [completed]);
    assert.deepEqual(commits, [review.withDispatches([completed])]);
  });

  test("a run that took a follow-up after the host was read", async () => {
    const followed = review.withDispatches([
      new Dispatch(
        Struct.assign(running, {
          followUp: { inbox: MessageIdSchema.make("msg_q") },
        })
      ),
    ]);

    const { commits, layer, records } = setup(followed);
    records.set(A, ENDED);

    assert.deepEqual(await run(settleFromHost(review), layer), []);
    assert.deepEqual(commits, []);
  });

  test("an end the host recorded under another session", async () => {
    const { commits, layer, records } = setup(review);
    records.set(A, { ...ENDED, parentID: "ses_else" });

    assert.deepEqual(await run(settleFromHost(review), layer), []);
    assert.deepEqual(commits, []);
  });

  test("a session the host has no record of", async () => {
    const { commits, layer } = setup(review);

    assert.deepEqual(await run(settleFromHost(review), layer), []);
    assert.deepEqual(commits, []);
  });

  test("a door that cannot commit", async () => {
    expectWarnings(/could not settle finished runs in /u);

    const { commits, layer, records } = setup(review, { fails: true });
    records.set(A, ENDED);

    assert.deepEqual(await run(settleFromHost(review), layer), []);
    assert.deepEqual(commits, []);
  });
});

describe("keepSettlingFromHost", () => {
  test("an end the host records after the first look settles at the look 15 seconds later", async () => {
    const { commits, layer, records } = setup(review);
    records.set(A, { busy: 1 });

    await run(
      Effect.gen(function* looks() {
        const seen = yield* Ref.make(review);
        const fiber = yield* Effect.forkChild(keepSettlingFromHost(seen));

        yield* TestClock.adjust("1 second");
        records.set(A, ENDED);
        yield* TestClock.adjust("13 seconds");
        assert.deepEqual(
          commits,
          [],
          "no look between the first and the 15th second"
        );

        yield* TestClock.adjust("1 second");
        assert.deepEqual(commits, [review.withDispatches([completed])]);

        yield* Fiber.interrupt(fiber);
      }),
      layer
    );
  });
});
