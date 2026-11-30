import assert from "node:assert/strict";
import { test } from "node:test";

import { Event } from "@opencode/schema/event";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Effect, Exit, Option, Stream } from "effect";

import { recording } from "./recording.ts";
import { worldFor } from "./world.ts";

const roots = {
  home: "/fixture/home",
  repo: "/fixture/repo",
  state: "/fixture/state",
  world: "/fixture",
};

test("only the Ship intent boundary registers a generated message ID", async () => {
  const trace = recording();
  const world = worldFor(roots, trace, () => 0);
  const host = await Effect.runPromise(world.activate);
  const id = SessionMessage.ID.make("msg_000000000001OracleInput001");

  const intent = {
    boot: "0dc841be-9f3f-42da-944c-a3eca8866b5d",
    id: "e3ec9882-5795-4b47-92c1-f3ececf3a7c7",
    inbox: { continuation: false, id },
    reason: "Could not send the ship prompt.",
    startedAt: 0,
    status: "paused",
  };

  await Effect.runPromise(host.context.storage.set("unrelated", intent));
  await Effect.runPromise(
    host.context.session.synthetic({
      id,
      sessionID: Session.ID.make("ses_liaison"),
      text: "Continue the existing Directorate review example",
    })
  );
  assert.deepEqual(trace.freshIds, []);

  await Effect.runPromise(host.context.storage.set("ship:ses_one", intent));
  await Effect.runPromise(host.context.storage.set("ship:ses_one", intent));
  await Effect.runPromise(host.context.storage.set("ship:ses_two", intent));
  assert.deepEqual(trace.freshIds, [
    { kind: "ship-message", origin: "prompt:ses_one:0", value: id },
    { kind: "ship-message", origin: "prompt:ses_two:0", value: id },
  ]);
});

test(
  "resubscribing consumes each event acknowledgement once, including distinct and replayed notifications",
  { timeout: 5000 },
  async () => {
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
