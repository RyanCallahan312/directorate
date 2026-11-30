import assert from "node:assert/strict";
import { test } from "node:test";

import { Event } from "@opencode/schema/event";
import { Effect, Exit, Option, Stream } from "effect";

import { recording } from "./recording.ts";
import { worldFor } from "./world.ts";

test(
  "resubscribing consumes each event acknowledgement once, including distinct and replayed notifications",
  { timeout: 5000 },
  async () => {
    const roots = {
      home: "/fixture/home",
      repo: "/fixture/repo",
      state: "/fixture/state",
      world: "/fixture",
    };

    const host = await Effect.runPromise(
      worldFor(roots, recording(), () => 0).activate
    );

    const head = Stream.runHead(host.context.event.subscribe());

    const first = {
      created: 0,
      data: { sessionID: "ses_first" },
      id: Event.ID.make("evt_first"),
      type: "session.created",
    };

    const second = {
      ...first,
      data: { sessionID: "ses_second" },
      id: Event.ID.make("evt_second"),
    };

    const initialAck = Effect.runPromise(host.emit(first, true));
    assert.deepEqual(await Effect.runPromise(head), Option.some(first));
    assert.equal(
      host.pending(),
      true,
      "yielding an item is not its acknowledgement"
    );

    const stop = new AbortController();
    const emptyPull = Effect.runPromiseExit(head, { signal: stop.signal });
    await initialAck;
    assert.equal(
      host.pending(),
      false,
      "the following pull acknowledges the first item"
    );
    stop.abort();
    assert.ok(Exit.isFailure(await emptyPull));

    await Effect.runPromise(host.emit(second, false));
    assert.deepEqual(await Effect.runPromise(head), Option.some(second));
    assert.equal(
      host.pending(),
      true,
      "a resubscription must not acknowledge the first item again"
    );

    const replayAck = Effect.runPromise(host.emit(second, true));
    assert.deepEqual(await Effect.runPromise(head), Option.some(second));
    assert.equal(
      host.pending(),
      true,
      "the replay still has its own pending acknowledgement"
    );

    const finish = new AbortController();
    const lastPull = Effect.runPromiseExit(head, { signal: finish.signal });
    await replayAck;
    assert.equal(
      host.pending(),
      false,
      "the replay is acknowledged on its own following pull"
    );
    finish.abort();
    assert.ok(Exit.isFailure(await lastPull));
  }
);
