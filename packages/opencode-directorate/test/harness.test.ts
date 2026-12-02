// The test harness's own guarantees: two Location activations share one state root and one host store, and a reload,
// with or without overlap, hands a review to the activation that replaces the old one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";

import { Cause, Effect, Exit, Option, Stream } from "effect";

import {
  eventBus,
  harness,
  reload,
  repo,
  sealOf,
  settled,
  twoLocations,
} from "./harness.ts";
import type { Harness } from "./harness.ts";

const seal = async (h: Harness) => {
  const sealed = await h.call("directorate_seal", {
    mode: "default",
    target: { kind: "auto" },
  });

  return sealOf(sealed.content);
};

test("two Location activations share the state root and the host store: each lists the other's review", async () => {
  const { first, second } = await twoLocations(repo(), repo());
  const id = await seal(first);

  assert.notEqual(first.S("lead"), second.S("lead"), "their sessions differ");
  assert.notEqual(first.scope, second.scope, "each has its own scope");

  // The second activation reads the first's review from the shared state root.
  const listed = await second.call("directorate_ledger_list", { seal: id });

  assert.match(listed.content, new RegExp(`^seal ${id} · default`, "u"));
  assert.match(listed.content, /No entries\./u);
});

test("a reload closes the old activation and the new one resumes its review; an overlapping one is built first", async () => {
  const h = await harness(repo(), "harness-reload");
  const id = await seal(h);
  const reloaded = await reload(h);

  assert.notEqual(reloaded.scope, h.scope);

  const read = await reloaded.call("directorate_ledger_list", { seal: id });

  assert.match(read.content, new RegExp(`^seal ${id} · default`, "u"));

  const overlapped = await reload(reloaded, true);
  const again = await overlapped.call("directorate_ledger_list", { seal: id });

  assert.equal(again.content, read.content);
});

test("ending a test cancels its wait for quiescence", async () => {
  const controller = new AbortController();
  const waiting = settled(undefined, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
});

test("the harness acknowledges an interrupted held event on the following pull", async () => {
  const bus = eventBus(() => 1);
  const head = Stream.runHead(bus.subscribe());
  const first = bus.holdNext();
  const stop = new AbortController();
  const interrupted = Effect.runPromiseExit(head, { signal: stop.signal });
  const following = new AbortController();
  const raw = { created: Number.NaN, data: { signed: -0 }, type: "arbitrary" };
  let acknowledged = false;

  const emit = bus.emit(raw).then(() => {
    acknowledged = true;
  });

  try {
    await first.entered;
    // Sample the emitter after its queued Promise continuations, with the gate still held.
    await turn();
    assert.equal(
      acknowledged,
      false,
      "the held pull did not acknowledge itself"
    );
    stop.abort();
    const exit = await interrupted;
    assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));

    const second = bus.holdNext();

    try {
      const received = Effect.runPromiseExit(head, {
        signal: following.signal,
      });

      bus.post(raw);
      await second.entered;
      await turn();
      assert.equal(
        acknowledged,
        true,
        "the following pull acknowledged the interrupted held event"
      );
      second.release();
      assert.deepEqual(await received, Exit.succeed(Option.some(raw)));
      await emit;
    } finally {
      following.abort();
      second.release();
    }
  } finally {
    stop.abort();
    first.release();
  }
});

test("the harness filters raw events and resets each dropped subscription", async ({
  signal,
}) => {
  const bus = eventBus(() => 1);

  const read = () =>
    Effect.runPromiseExit(
      Stream.runHead(bus.subscribe({ types: ["session.created"] })),
      { signal }
    );

  const raw = {
    created: Number.NaN,
    data: { signed: -0 },
    type: "session.created",
  };

  const next = { ...raw, data: { next: true } };
  const skipped = bus.emit({ ...raw, type: "arbitrary" });
  bus.post(raw);
  const following = bus.emit(next);

  assert.deepEqual(await read(), Exit.succeed(Option.some(raw)));
  await skipped;
  assert.deepEqual(await read(), Exit.succeed(Option.some(next)));

  const dropAndReadGap = async (round: number) => {
    let completed = false;

    const empty = read().then((exit) => {
      completed = true;

      return exit;
    });

    await following;
    await turn();
    assert.equal(completed, false, `round ${round}: no stale drop`);

    bus.drop();
    const exit = await empty;
    assert.ok(Exit.isFailure(exit));
    assert.equal(
      Option.getOrUndefined(Cause.findErrorOption(exit.cause))?._tag,
      "SubscriptionDropped"
    );

    const gap = { ...raw, data: { round } };
    bus.post(gap);
    assert.deepEqual(await read(), Exit.succeed(Option.some(gap)));
  };

  await dropAndReadGap(1);
  await dropAndReadGap(2);
});
