// Every hook the plugin registers answers the host within HOOK_DEADLINE (10 seconds), whatever it waits on: a host read
// that never answers ends at the hook's deadline, and the hook takes its safe outcome instead. No hook scans the store:
// a dispatched session whose Liaison was taken over is found by its session hint, which boot adoption rebuilds after a
// restart.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { Session } from "@opencode/schema/session";
import {
  DateTime,
  Effect,
  Exit,
  Fiber,
  Option,
  Schema,
  Scope,
  Tracer,
} from "effect";
import { TestClock } from "effect/testing";

import { SessionIdSchema } from "../src/platform/host-id.ts";
import { Claims } from "../src/platform/platform.ts";
import { Seal, SealJson } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import {
  harness,
  permissionEvent,
  present,
  repo,
  sealOf,
  state,
} from "./harness.ts";
import type { SessionHookEvent } from "./harness.ts";
import { expectWarnings, runPromise } from "./logs.ts";

const START = DateTime.toEpochMillis(
  DateTime.makeUnsafe("2026-11-02T09:00:00.000Z")
);

/** The spans of a scan of the store: each reads every seal it holds. */
const STORE_SCANS = new Set([
  "Records.list",
  "Records.listWithout",
  "Records.openSeals",
]);

/** Every scan of the store any plugin instance entered, by span name, in order. */
const scans: string[] = [];

/**
 * A runner for plugin instances over the current context, with every span watched: a scan of the store goes into
 * `scans`. The plugin captures its services as it loads, so the watch goes on the runner it loads with.
 */
const watchedRunner = Effect.gen(function* watchedRunner() {
  const context = yield* Effect.context<never>();
  const tracer = yield* Effect.tracer;

  const watched = Tracer.make({
    context: tracer.context,
    span(options) {
      if (STORE_SCANS.has(options.name)) {
        scans.push(options.name);
      }

      return tracer.span(options);
    },
  });

  return <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.runPromiseWith(context)(
      Effect.provideService(effect, Tracer.Tracer, watched)
    );
});

/** How many times the store was scanned while `run` ran. */
const scansDuring = async (run: () => Promise<void>) => {
  const before = scans.length;
  await run();

  return scans.length - before;
};

/** A host read that never answers until the test lets it go. */
const wedge = () => {
  const { promise, resolve } = Promise.withResolvers<true>();

  return {
    hold: async () => {
      await promise;
    },
    release: () => resolve(true),
  };
};

/**
 * Runs `hook` and moves the test clock on a second at a time, letting the hook settle in real time between steps, until
 * it has returned: the virtual seconds that took, or none if it had not returned once HOOK_DEADLINE had passed.
 */
const secondsUntil = (hook: () => Promise<void>) =>
  Effect.gen(function* stepping() {
    const running = yield* Effect.forkChild(Effect.promise(hook));

    const returnedWithin = (millis: number) =>
      Effect.raceFirst(
        Fiber.await(running).pipe(Effect.as(true)),
        Effect.promise(() => delay(millis)).pipe(Effect.as(false))
      );

    for (let second = 0; second <= 10; second += 1) {
      // At the deadline itself the hook still finishes its own work (a seal read from disk), in real time.
      if (yield* returnedWithin(second === 10 ? 2000 : 100)) {
        return Option.some(second);
      }

      if (second < 10) {
        yield* TestClock.adjust("1 second");
      }
    }

    return Option.none<number>();
  });

/**
 * Runs a hook on the test clock (`secondsUntil`), asserting it returned by HOOK_DEADLINE without scanning the store.
 */
const returnsInTime = (what: string, hook: () => Promise<void>) =>
  Effect.gen(function* timed() {
    const before = scans.length;
    const took = yield* secondsUntil(hook);

    assert.ok(
      Option.exists(took, (seconds) => seconds <= 10),
      `${what} returned within 10 seconds`
    );
    assert.equal(scans.length - before, 0, `${what}: no scan of the store`);
  });

/** Forgets the process's hint that `session` works on `seal`, as a restart of the server would. */
const forgetHints = (session: string, seal: string) =>
  runPromise(
    Claims.use((claims) =>
      Effect.all(
        [
          claims.dropSealHint(
            SessionIdSchema.make(session),
            SealIdSchema.make(seal)
          ),
          claims.dropParentHint(SessionIdSchema.make(session)),
        ],
        { discard: true }
      )
    ).pipe(Effect.provide(Claims.layer))
  );

/** The seal `session` is hinted to now, if any. */
const hintOf = (session: string) =>
  Claims.use((claims) => claims.sealHint(SessionIdSchema.make(session))).pipe(
    Effect.provide(Claims.layer)
  );

/** A plugin on the test clock over a fresh repository, with its scans of the store watched, and a review its Liaison sealed. */
const sealedOnTestClock = Effect.gen(function* sealed() {
  yield* TestClock.setTime(START);
  const run = yield* watchedRunner;
  const h = yield* Effect.promise(() => harness(repo(), undefined, run));

  const { content } = yield* Effect.promise(() =>
    h.call("directorate_seal", { target: { kind: "local" } })
  );

  return { h, seal: sealOf(content) };
});

const requestOf = (
  sessionID: string,
  agent: string,
  tools: SessionHookEvent["tools"] = {}
): SessionHookEvent => ({
  agent,
  messages: [],
  sessionID,
  system: [],
  tools,
});

test("permission.evaluate returns within 10 seconds when the host never answers, refusing a caller it could not name and leaving a launch to the host's rules", () =>
  runPromise(
    Effect.gen(function* evaluate() {
      const { h, seal } = yield* sealedOnTestClock;
      const lead = h.S("lead");
      const record = wedge();
      const marker = wedge();

      expectWarnings(
        /did not answer within the hook's 10s: the caller is refused/u,
        /did not answer within the hook's 10s: the host's own rules decide the launch/u
      );

      // A harness call that names no agent: the session's record is asked, and never comes.
      h.beforeGet(record.hold);
      const unnamed = permissionEvent(undefined, "directorate_read", seal);
      const hook = present(h.hooks["permission.evaluate"]);

      yield* returnsInTime("permission.evaluate", () => hook(unnamed));
      assert.equal(
        unnamed.effect,
        "deny",
        "a caller it could not name is refused"
      );

      // The Liaison launches an Auditor after a restart lost its session's hint; its marker is asked, and never comes.
      yield* Effect.promise(() => forgetHints(lead, seal));
      h.beforeEntries(marker.hold);

      const launching = {
        action: "subagent",
        agent: "directorate_liaison",
        effect: "allow",
        resources: ["directorate_auditor"],
        sessionID: lead,
      };

      yield* returnsInTime("permission.evaluate", () => hook(launching));
      assert.equal(launching.effect, "allow", "the host's own rules decide");

      record.release();
      marker.release();
      h.beforeGet();
      h.beforeEntries();
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("each session prefix hook returns within 10 seconds when the host never answers, and the request goes without Directorate lines", () =>
  runPromise(
    Effect.gen(function* prefix() {
      const { h, seal } = yield* sealedOnTestClock;
      const lead = h.S("lead");
      const marker = wedge();

      expectWarnings(
        /did not answer within the hook's 10s: the request goes without Directorate lines/u
      );

      yield* Effect.promise(() => forgetHints(lead, seal));
      h.beforeEntries(marker.hold);

      for (const kind of ["context", "compaction", "generate"] as const) {
        const request = requestOf(lead, "directorate_liaison", {
          directorate_read: {},
        });

        const hook = present(h.hooks[`session.${kind}`]);

        yield* returnsInTime(`session.${kind}`, () => hook(request));

        assert.deepEqual(request.system, [], `${kind}: no Directorate lines`);
        assert.deepEqual(
          Object.keys(request.tools),
          ["directorate_read"],
          `${kind}: the tools as they came`
        );
      }

      marker.release();
      h.beforeEntries();
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("the ship loop's context and idle hooks return within 10 seconds when plugin storage never answers", () =>
  runPromise(
    Effect.gen(function* ship() {
      const { h } = yield* sealedOnTestClock;
      const lead = h.S("lead");
      const stored = wedge();

      expectWarnings(
        /did not answer within the hook's 10s: the request goes without the ship's plan/u,
        /did not answer within the hook's 10s: the ship reconciles on its own watch/u
      );

      h.beforeStorageGet(stored.hold);

      // A request outside The Directorate: only the ship loop reads anything for it.
      const request = requestOf(lead, "build");
      const context = present(h.hooks["session.context"]);

      yield* returnsInTime("session.context", () => context(request));
      assert.deepEqual(request.messages, [], "the request as it came");

      yield* returnsInTime("session.experimental.idle", () =>
        h.idle("lead", [
          {
            agent: "directorate_liaison",
            childSessionID: Session.ID.make(h.S("worker")),
            description: "a review",
            kind: "subagent",
            sessionID: Session.ID.make(lead),
          },
        ])
      );

      stored.release();
      h.beforeStorageGet();
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("the subagent hooks return within 10 seconds when the host never answers: the launch goes as sent, and its result is left to the review's reconciliation", () =>
  runPromise(
    Effect.gen(function* subagent() {
      const { h, seal } = yield* sealedOnTestClock;
      const lead = h.S("lead");
      const marker = wedge();

      expectWarnings(
        /did not answer within the hook's 10s: the launch goes as the host sent it/u,
        /did not answer within the hook's 10s: the review the call was launched for settles it from the host's record/u
      );

      // A launch made while the host answered, so the call's origin is the review's.
      const returned = yield* Effect.promise(() =>
        h.launch("c1", "directorate_auditor", "question: q1", "a", "completed")
      );

      yield* Effect.promise(() => forgetHints(lead, seal));
      h.beforeEntries(marker.hold);

      const launch = {
        agent: "directorate_liaison",
        id: "c2",
        input: {
          agent: "directorate_auditor",
          description: "as sent",
          prompt: "question: q2",
        },
        sessionID: lead,
        tool: "subagent",
      };

      const before = present(h.hooks["tool.execute.before"]);

      yield* returnsInTime("tool.execute.before", () => before(launch));
      assert.equal(
        launch.input.description,
        "as sent",
        "the launch goes as the host sent it"
      );

      yield* returnsInTime("tool.execute.after", returned);

      marker.release();
      h.beforeEntries();
    }).pipe(Effect.provide(TestClock.layer()))
  ));

/** The stored seal `id`, through its codec. */
const sealJson = (id: string) =>
  Schema.decodeSync(SealJson)(
    readFileSync(path.join(state, id, "seal.json"), "utf-8")
  );

/** Rewrites a stored seal through its codec and class. */
const reviseSeal = (id: string, revise: (s: Seal) => Seal) => {
  writeFileSync(
    path.join(state, id, "seal.json"),
    Schema.encodeSync(SealJson)(revise(sealJson(id)))
  );
};

test("a dispatched session whose Liaison was taken over finds its review on a hook path by its hint, without a scan, even after a restart", async () => {
  const dir = repo();

  const run = await runPromise(watchedRunner);
  const first = await harness(dir, "hooks-takeover", run);

  const { content } = await first.call("directorate_seal", {
    target: { kind: "local" },
  });

  const seal = sealOf(content);
  const child = first.S("a");

  const returned = await first.launch(
    "c1",
    "directorate_auditor",
    "question: q1",
    "a",
    "running"
  );

  await returned();

  // Another Liaison takes the review over: the former Liaison's hint and marker go, and the child's parent link stays.
  await first.call(
    "directorate_seal",
    { resume: seal },
    "directorate_liaison",
    "next"
  );

  // Past its deadline, inside the grace period: locked, and not yet filed.
  reviseSeal(seal, (s) =>
    Seal.make({
      ...s,
      createdAt: DateTime.makeUnsafe(Date.now() - 60 * 60_000),
      deadline: DateTime.makeUnsafe(Date.now() - 30_000),
    })
  );

  /** The child's next request, and how many times the store was scanned while its prefix was built. */
  const childRequest = async (h: typeof first) => {
    const request = requestOf(child, "directorate_auditor", {
      directorate_read: {},
    });

    const scanned = await scansDuring(() =>
      present(h.hooks["session.context"])(request)
    );

    return { request, scanned };
  };

  const live = await childRequest(first);

  assert.match(
    live.request.system.map((part) => part.text).join("\n"),
    /DIRECTORATE \/\/ LOCKDOWN/u,
    "the child's review is found: it is locked down"
  );
  assert.equal(live.scanned, 0, "no scan of the store");

  // The server restarts: the process's hints are gone, and the new activation's boot adopts the review again.
  await runPromise(Scope.close(first.scope, Exit.void));
  await forgetHints(child, seal);
  assert.equal(await runPromise(hintOf(child)), undefined);

  const reloaded = await harness(dir, "hooks-takeover", run);

  // A tool call waits until the new activation has booted (adopted its home reviews).
  await reloaded.call(
    "directorate_ledger_list",
    { seal },
    "directorate_liaison",
    "next"
  );

  const after = await childRequest(reloaded);

  assert.equal(after.scanned, 0, "no scan of the store after the restart");
  assert.match(
    after.request.system.map((part) => part.text).join("\n"),
    /DIRECTORATE \/\/ LOCKDOWN/u,
    "after the restart the child's review is found by the hint boot rebuilt"
  );

  // A hint lost again (the table keeps only the newest few thousand): the hook still never scans.
  await forgetHints(child, seal);
  const lost = await childRequest(reloaded);
  assert.equal(lost.scanned, 0, "no scan of the store without the hint");
});
