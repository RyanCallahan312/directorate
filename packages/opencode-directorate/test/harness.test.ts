// The test harness's own guarantees: two Location activations share one state root and one host store, and a reload,
// with or without overlap, hands a review to the activation that replaces the old one. The fake host's doubles are
// pinned here through an activation that captures the host instead of running the plugin: what each read, write and
// admission does, how a test holds them, and that a hold the test never let go of is released at its end.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";

import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import {
  Cause,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Option,
  Predicate,
  Stream,
} from "effect";

import { hostWorld } from "./blackbox/fake-host.ts";
import {
  blockedWaits,
  eventBus,
  harness,
  present,
  reload,
  repo,
  sealOf,
  settled,
  testWorld,
  twoLocations,
} from "./harness.ts";
import type { Harness, HostContext, HostWorld } from "./harness.ts";
import { runPromise, runPromiseExit } from "./logs.ts";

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

/** An activation over the fake host that only captures the host and records every event it is sent. */
const bare = async (dir = repo(), ids?: string) => {
  let captured: HostContext | undefined;
  const events: { data: unknown; type: string }[] = [];

  const h = await harness(
    dir,
    ids,
    undefined,
    undefined,
    undefined,
    undefined,
    (host) =>
      Effect.gen(function* capture() {
        captured = host;

        yield* Stream.runForEach(host.event.subscribe(), ({ data, type }) =>
          Effect.sync(() => {
            events.push({ data, type });
          })
        ).pipe(Effect.forkScoped);
      })
  );

  return { ctx: present(captured), events, h };
};

const threeTurns = async () => {
  await turn();
  await turn();
  await turn();

  return true;
};

/** Whether `promise` is still pending after the event loop has turned a few times. */
const pending = (promise: Promise<unknown>) => {
  const settling = async () => {
    await Promise.allSettled([promise]);

    return false;
  };

  return Promise.race([settling(), threeTurns()]);
};

const gate = () => Promise.withResolvers<null>();

/** Holds until `held` settles. */
const until = (held: Promise<unknown>) => async () => {
  await held;
};

/** A hold the test never lets go of. */
const never = until(gate().promise);

/** The tag of the error an exit failed with. */
const failedWith = (exit: Exit.Exit<unknown, unknown>) => {
  const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;

  return Predicate.hasProperty(error, "_tag") ? error._tag : undefined;
};

test("the host holds a session read, an instruction read, a storage read and a storage write until the test lets go", async () => {
  const { ctx, h } = await bare();
  const lead = h.S("lead");

  const storageRead = gate();
  h.beforeStorageGet(until(storageRead.promise));
  const read = runPromise(ctx.storage.get("k"));
  assert.equal(await pending(read), true, "the storage read waits");
  storageRead.resolve(null);
  assert.equal(await read, undefined);
  h.beforeStorageGet();

  const storageWrite = gate();
  const seen: [string, unknown][] = [];

  h.beforeSet(async (key, value) => {
    seen.push([key, value]);
    await storageWrite.promise;
  });

  const write = runPromise(ctx.storage.set("k", { v: 1 }));
  assert.equal(await pending(write), true, "the storage write waits");
  assert.equal(
    testWorld().storage.has("k"),
    false,
    "nothing is written while it waits"
  );
  storageWrite.resolve(null);
  await write;
  assert.deepEqual(seen, [["k", { v: 1 }]]);
  assert.deepEqual(testWorld().storage.get("k"), { v: 1 });
  h.beforeSet();

  const sessionRead = gate();
  h.beforeGet(until(sessionRead.promise));
  const got = runPromise(ctx.session.get({ sessionID: lead }));
  assert.equal(await pending(got), true, "the session read waits");
  sessionRead.resolve(null);
  const record = await got;
  assert.equal(record.id, lead);
  h.beforeGet();

  const entryRead = gate();
  h.beforeEntries(until(entryRead.promise));

  const listed = runPromise(
    ctx.session.instructions.entry.list({ sessionID: lead })
  );

  assert.equal(await pending(listed), true, "the instruction read waits");
  entryRead.resolve(null);
  assert.deepEqual(await listed, []);
  h.beforeEntries();

  // With no hook, nothing waits.
  await runPromise(ctx.storage.set("k", { v: 2 }));
  assert.deepEqual(await runPromise(ctx.storage.get("k")), { v: 2 });
});

/** What the next test left held, for the one after it to see released. */
const leftHeld: Promise<unknown>[] = [];

/** The event it left held: the plugin's subscription closed before its next pull, so it was never acknowledged. */
const leftUnacknowledged: Promise<unknown>[] = [];

test("a test leaves holds it never let go of: reads, a write, an admission and an event", async () => {
  const { ctx, h } = await bare();
  const lead = h.S("lead");

  h.beforeStorageGet(never);
  h.beforeSet(never);
  h.beforeGet(never);
  h.beforeEntries(never);
  h.duringAdmission(never);
  const event = h.bus.holdNext();

  leftHeld.push(
    runPromise(ctx.storage.get("held")),
    runPromise(ctx.storage.set("held", 1)),
    runPromise(ctx.session.get({ sessionID: lead })),
    runPromise(ctx.session.instructions.entry.list({ sessionID: lead })),
    runPromise(ctx.session.prompt({ sessionID: lead, text: "held" }))
  );

  leftUnacknowledged.push(
    h.bus.emit({ data: { sessionID: lead }, type: "held" })
  );

  await event.entered;

  assert.deepEqual(
    await Promise.all([...leftHeld, ...leftUnacknowledged].map(pending)),
    [true, true, true, true, true, true]
  );
});

test("…and the harness released every one of them at that test's end, closing the activation the event was held in", async () => {
  assert.equal(leftHeld.length, 5);
  await Promise.all(leftHeld);
  assert.equal(await pending(present(leftUnacknowledged[0])), true);
});

test("host storage keeps copies, records each read, scans a prefix in insertion order, and removes", async () => {
  const { ctx } = await bare();
  const value = { nested: { n: 1 } };

  await runPromise(ctx.storage.set("p:b", value));
  value.nested.n = 2;
  assert.deepEqual(
    testWorld().storage.get("p:b"),
    { nested: { n: 1 } },
    "written a copy"
  );

  const read = await runPromise(ctx.storage.get("p:b"));
  assert.deepEqual(read, { nested: { n: 1 } });
  assert.notEqual(read, testWorld().storage.get("p:b"), "read a copy");

  await runPromise(ctx.storage.set("p:a", 1));
  await runPromise(ctx.storage.set("q:a", 2));
  await runPromise(ctx.storage.get("missing"));
  assert.deepEqual(testWorld().storageReads, ["p:b", "missing"]);

  assert.deepEqual(
    await runPromise(ctx.storage.scan({ limit: 1, prefix: "p:" })),
    {
      entries: [
        { key: "p:b", value: { nested: { n: 1 } } },
        { key: "p:a", value: 1 },
      ],
    },
    "every match, in the order written, unpaged"
  );

  await runPromise(ctx.storage.remove("p:b"));
  assert.deepEqual([...testWorld().storage.keys()], ["p:a", "q:a"]);
});

test("the session double: what the host records of a session, a move, a deletion the activation alone remembers", async () => {
  const dir = repo();
  const { ctx, events, h } = await bare(dir, "harness-sessions");

  const get = (name: string) =>
    runPromiseExit(ctx.session.get({ sessionID: h.S(name) }));

  assert.deepEqual(
    await get("unknown"),
    Exit.succeed({
      agent: undefined,
      id: h.S("unknown"),
      location: { directory: dir },
      parentID: undefined,
      time: {},
    }),
    "an unknown session reads as a bare record"
  );

  await h.createSession("child", "directorate_reviewer", "lead", "a title");
  assert.equal(
    testWorld().sessionAgents.get(h.S("child")),
    "directorate_reviewer"
  );
  assert.equal(testWorld().parents.get(h.S("child")), h.S("lead"));

  assert.deepEqual(events.at(-1), {
    data: {
      agent: "directorate_reviewer",
      parentID: h.S("lead"),
      sessionID: h.S("child"),
      title: "a title",
    },
    type: "session.created",
  });

  testWorld().movedSessions.set(h.S("child"), "/elsewhere");

  testWorld().sessionRecords.set(h.S("child"), {
    outcome: "failed",
    time: { busy: undefined },
  });

  const child = await runPromise(ctx.session.get({ sessionID: h.S("child") }));
  assert.equal(child.agent, "directorate_reviewer");
  assert.deepEqual(child.location, { directory: "/elsewhere" });
  assert.equal(child.outcome, "failed");

  await h.deleteSession("child");
  assert.equal(events.at(-1)?.type, "session.deleted");
  assert.equal(failedWith(await get("child")), "Session.NotFoundError");

  // A deletion is the activation's own: the next one reads the session again.
  const next = await bare(dir, "harness-sessions");

  const again = await runPromise(
    next.ctx.session.get({ sessionID: h.S("child") })
  );

  assert.equal(again.agent, "directorate_reviewer");
});

test("instruction entries: put, list and remove per session; the host refuses a failing session's writes", async () => {
  const { ctx, h } = await bare();
  const lead = h.S("lead");
  const { entry } = ctx.session.instructions;

  await runPromise(entry.put({ key: "a", sessionID: lead, value: "1" }));
  await runPromise(entry.put({ key: "b", sessionID: lead, value: "2" }));
  await runPromise(entry.remove({ key: "a", sessionID: lead }));

  assert.deepEqual(await runPromise(entry.list({ sessionID: lead })), [
    { key: "b", value: "2" },
  ]);

  assert.deepEqual([...present(testWorld().entries.get(lead))], [["b", "2"]]);

  testWorld().failingEntries.add(lead);

  try {
    const refused = await runPromiseExit(
      entry.put({ key: "c", sessionID: lead, value: "3" })
    );

    assert.equal(failedWith(refused), "Denied");
  } finally {
    testWorld().failingEntries.delete(lead);
  }
});

test("admission: the first admission of an ID wins, the host queues and announces it before the caller returns", async () => {
  const { ctx, events, h } = await bare();
  const lead = h.S("lead");
  const id = SessionMessage.ID.make("msg_first");
  const order: string[] = [];

  h.duringAdmission((input) => {
    order.push(
      `admitting ${input.text}; queued ${testWorld().inbox.has(input.id)}`
    );

    return Promise.resolve();
  });

  const first = await runPromise(
    ctx.session.prompt({ id, sessionID: lead, text: "one" })
  );

  const second = await runPromise(
    ctx.session.prompt({ delivery: "steer", id, sessionID: lead, text: "two" })
  );

  assert.equal(second, first, "the held item answers the second admission");
  assert.equal(first.delivery, "queue");
  assert.deepEqual(first.payload.text, "one");

  assert.deepEqual(order, [
    "admitting one; queued true",
    "admitting two; queued true",
  ]);

  assert.equal(h.prompts.length, 2, "both calls are recorded");

  assert.deepEqual(
    testWorld().inbox.items.map((item) => item.id),
    [id]
  );

  // An emitted event is acknowledged once the consumer handled every event queued before it.
  await h.bus.emit({ data: {}, type: "barrier" });

  assert.deepEqual(
    events.filter(({ type }) => type === "session.inbox.enqueued").length,
    1,
    "one enqueued event"
  );

  const notice = SessionMessage.ID.make("msg_notice");

  await runPromise(
    ctx.session.synthetic({ id: notice, sessionID: lead, text: "told" })
  );

  await runPromise(
    ctx.session.synthetic({ id: notice, sessionID: lead, text: "again" })
  );

  assert.deepEqual(h.notices, ["told"], "a repeated notice is not told twice");
  assert.equal(present(testWorld().inbox.items.at(-1)).delivery, "steer");
  assert.equal(await runPromise(Deferred.await(h.notified)), "told");

  h.duringAdmission();
  h.rejectNextPrompt(new Error("refused once"));

  const refused = await runPromiseExit(
    ctx.session.prompt({ sessionID: lead, text: "three" })
  );

  assert.ok(Exit.isFailure(refused));
  await runPromise(ctx.session.prompt({ sessionID: lead, text: "four" }));

  assert.deepEqual(
    testWorld().inbox.items.map((item) => item.payload.text),
    ["one", "told", "four"],
    "a rejected prompt queues nothing, and only the next is rejected"
  );
});

test("history projection: a promoted input projects once, outcomes add idle markers, compaction leaves a checkpoint", async () => {
  const { ctx, events, h } = await bare();
  const lead = h.S("lead");
  const history = () => runPromise(ctx.session.context({ sessionID: lead }));

  await h.projectOrdinary("hello");
  const item = present(testWorld().inbox.items.at(-1));
  await h.promote(item);
  await h.promote(item, false);
  const promoted = await history();

  assert.deepEqual(
    promoted.map((message) => message.id),
    [item.id],
    "an input projects once"
  );

  assert.deepEqual(
    events.map(({ type }) => type),
    [
      "session.inbox.enqueued",
      "session.inbox.delivered",
      "session.inbox.delivered",
    ]
  );

  h.projectOutcome("started");
  assert.equal(testWorld().executing.has(lead), true);

  const succeeded = h.projectOutcome("succeeded");
  const marker = present(testWorld().inbox.history.get(lead)?.at(-1));

  assert.equal(
    marker.type === "idle" && DateTime.toEpochMillis(marker.time.created),
    succeeded,
    "an outcome answers the time it was projected at"
  );

  const ended = () =>
    DateTime.toEpochMillis(
      present(testWorld().sessionRecords.get(lead)?.time.idle)
    );

  const first = ended();
  h.projectOutcome("failed");
  assert.equal(testWorld().executing.has(lead), false);
  assert.ok(ended() > first, "an end lands past the previous end");
  const settledHistory = await history();

  assert.deepEqual(
    settledHistory.map((message) => message.type),
    ["user", "idle", "idle"]
  );

  assert.equal(present(testWorld().inbox.history.get(lead)).length, 3);

  h.compactHistory(lead, "so far");
  const compacted = await history();

  assert.deepEqual(
    compacted.map((message) => message.type),
    ["compaction"]
  );
});

test("session.wait returns at once unless the session executes; then it blocks until interrupted", async () => {
  const { ctx, h } = await bare();
  const lead = Session.ID.make(h.S("lead"));

  await runPromise(ctx.session.wait({ sessionID: lead }));

  h.projectOutcome("started");
  const stop = new AbortController();

  const waiting = runPromiseExit(ctx.session.wait({ sessionID: lead }), {
    signal: stop.signal,
  });

  assert.equal(await pending(waiting), true);
  assert.equal(blockedWaits(), 1);
  stop.abort();
  await waiting;
  assert.equal(blockedWaits(), 0);

  // A wait that completes the execution, as OpenCode's does once the session goes idle.
  h.completeOnWait("lead");
  await runPromise(ctx.session.wait({ sessionID: lead }));
  assert.equal(testWorld().executing.has(lead), false);
  assert.equal(
    present(testWorld().sessionRecords.get(lead)).outcome,
    "succeeded"
  );
});

/** The world the previous test left its host state in. */
const leftWorld: HostWorld[] = [];

test("a test leaves host state behind: storage, reads, entries, sessions, the inbox, history, records, executions", async () => {
  const { ctx, h } = await bare();
  const lead = h.S("lead");

  await runPromise(ctx.storage.set("left", 1));
  await runPromise(ctx.storage.get("left"));

  await runPromise(
    ctx.session.instructions.entry.put({
      key: "k",
      sessionID: lead,
      value: "v",
    })
  );

  await h.createSession("child", "build", "lead");
  await h.move("/elsewhere");
  testWorld().failingEntries.add(lead);
  await h.projectOrdinary("left");
  h.projectOutcome("started");
  leftWorld.push(h.world);
});

test("…and the next test starts from a world of its own, with none of it", () => {
  const world = testWorld();

  assert.notEqual(world, leftWorld[0]);
  assert.equal(world.storage.size, 0);
  assert.equal(world.storageReads.length, 0);
  assert.equal(world.entries.size, 0);
  assert.equal(world.failingEntries.size, 0);
  assert.equal(world.sessionAgents.size, 0);
  assert.equal(world.parents.size, 0);
  assert.equal(world.movedSessions.size, 0);
  assert.equal(world.inbox.items.length, 0);
  assert.equal(world.inbox.history.size, 0);
  assert.equal(world.sessionRecords.size, 0);
  assert.equal(world.executing.size, 0);
});

test("an activation given a world of its own shares nothing with the test's", async () => {
  const own = hostWorld();
  const { h } = await bare();

  const isolated = await harness(
    repo(),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    own
  );

  await isolated.createSession("lead", "build");
  assert.equal(isolated.world, own);
  assert.equal(own.sessionAgents.get(isolated.S("lead")), "build");
  assert.equal(h.world, testWorld());
  assert.equal(testWorld().sessionAgents.size, 0);
});

test("a reload keeps the host's state, with and without overlap; two Locations share the host store", async () => {
  const dir = repo();
  const { ctx, h } = await bare(dir, "harness-host-reload");
  const lead = h.S("lead");

  await runPromise(ctx.storage.set("kept", 1));

  await runPromise(
    ctx.session.instructions.entry.put({
      key: "k",
      sessionID: lead,
      value: "v",
    })
  );

  await h.createSession("lead", "build");
  await h.projectOrdinary("kept");

  const check = (next: Harness, name: string) => {
    assert.equal(next.S("lead"), lead, `${name}: the same session ids`);
    assert.notEqual(next.scope, h.scope, `${name}: a new scope`);
    assert.deepEqual(testWorld().storage.get("kept"), 1, `${name}: storage`);
    assert.deepEqual([...present(testWorld().entries.get(lead))], [["k", "v"]]);
    assert.equal(testWorld().sessionAgents.get(lead), "build");
    assert.equal(testWorld().inbox.items.length, 1);
    assert.equal(present(testWorld().inbox.history.get(lead)).length, 1);
  };

  const reloaded = await reload(h);
  check(reloaded, "reload");
  const overlapped = await reload(reloaded, true);
  check(overlapped, "overlapping reload");
  assert.equal(reloaded.world, h.world, "a reload hands its world on");
  assert.equal(overlapped.world, h.world);

  const { first, second } = await twoLocations(repo(), repo());
  assert.equal(first.world, second.world, "two Locations share one world");
  assert.notEqual(first.S("lead"), second.S("lead"));
  assert.notEqual(first.built.dir, second.built.dir);
  assert.deepEqual(
    testWorld().storage.get("kept"),
    1,
    "both Locations see one store"
  );
});
