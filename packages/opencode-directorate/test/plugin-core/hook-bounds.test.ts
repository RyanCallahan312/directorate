import { test } from "bun:test";
// Every hook the plugin registers answers the host within HOOK_DEADLINE (10 seconds), whatever it waits on: a host read,
// a plugin-storage read, or a local-disk read that never answers ends at the hook's deadline, and the hook takes its safe
// outcome instead. Budget enforcement fails closed there: a Directorate dispatch whose review cannot be confirmed is
// refused, retryably, and a Directorate agent's request is built as at lockdown. The common case needs no wait at all:
// the review the session's hint names answers from its live actor here. No hook scans the store: a dispatched session
// whose Liaison was taken over is found by its session hint, which boot adoption rebuilds after a restart.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Session } from "@opencode/schema/session";
import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Schema,
  Scope,
  Tracer,
} from "effect";
import { TestClock } from "effect/testing";

import { HOOK_DEADLINE } from "../../src/platform/hook-deadline.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { Seal, SealJson } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import {
  harness,
  permissionEvent,
  present,
  repo,
  sealOf,
  state,
  testWorld,
} from "../harness.ts";
import type { SessionHookEvent } from "../harness.ts";
import { expectWarnings, runPromise } from "../logs.ts";
import { useProcessClaims, writerCapabilities } from "../process-claims.ts";
import { wallSleep } from "../wall-sleep.ts";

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

/** Whether the local disk answers reads now; `wedgeDisk` holds them until `release`. */
let disk = Option.none<Promise<true>>();

/** Lets every read the disk's wedge holds go: the wedge's own release, which `unwedged` runs too. */
let letDiskGo = () => {};

/** Every read of the local disk from now on waits until the returned thunk lets it (and every later one) go. */
const wedgeDisk = () => {
  const { promise, resolve } = Promise.withResolvers<true>();

  disk = Option.some(promise);

  letDiskGo = () => {
    disk = Option.none();
    resolve(true);
  };

  return letDiskGo;
};

/** Runs a test's body, the disk let go however it ends: a test whose assertion failed leaves no read held. */
const unwedged = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  body.pipe(Effect.ensuring(Effect.sync(() => letDiskGo())));

/** Signals the next read that meets a wedge: `next()` before the hook runs, then its promise resolves as one does. */
const entries = () => {
  let waiting = Option.none<PromiseWithResolvers<true>>();

  return {
    entered: () => {
      if (Option.isSome(waiting)) {
        waiting.value.resolve(true);
      }
    },
    next: () => {
      const made = Promise.withResolvers<true>();
      waiting = Option.some(made);

      return made.promise;
    },
  };
};

const DiskEntry = Context.Reference<() => void>("test/hook-bounds/DiskEntry", {
  defaultValue: () => () => {},
});

// Bridge the host's Promise hook to its Effect runner. An unrelated actor's
// disk reads must not start this hook's deadline.
const diskEntryForHook = new AsyncLocalStorage<() => void>();

/** A local-disk read: held while the disk is wedged. */
const onDisk = <A, E>(read: Effect.Effect<A, E>) =>
  Effect.suspend(() =>
    Option.match(disk, {
      onNone: () => read,
      onSome: (held) =>
        DiskEntry.pipe(
          Effect.flatMap((entered) => Effect.sync(entered)),
          Effect.andThen(Effect.promise(() => held)),
          Effect.andThen(read)
        ),
    })
  );

/** Node's filesystem, its reads held while the disk is wedged. */
const wedgeableFileSystem = Effect.map(
  Effect.service(FileSystem.FileSystem),
  (fs) =>
    FileSystem.FileSystem.of({
      ...fs,
      exists: (file) => onDisk(fs.exists(file)),
      readDirectory: (directory, options) =>
        onDisk(fs.readDirectory(directory, options)),
      readFile: (file) => onDisk(fs.readFile(file)),
      readFileString: (file, encoding) =>
        onDisk(fs.readFileString(file, encoding)),
      stat: (file) => onDisk(fs.stat(file)),
    })
).pipe(Effect.provide(NodeFileSystem.layer));

/**
 * A runner for plugin instances over the current context, with every span watched (a scan of the store goes into
 * `scans`) and the local disk wedgeable. The plugin captures its services as it loads, so both go on the runner it loads
 * with.
 */
const watchedRunner = Effect.gen(function* watchedRunner() {
  const context = yield* Effect.context<never>();
  const tracer = yield* Effect.tracer;
  const fs = yield* wedgeableFileSystem;

  const watched = Tracer.make({
    context: tracer.context,
    span(options) {
      if (STORE_SCANS.has(options.name)) {
        scans.push(options.name);
      }

      return tracer.span(options);
    },
  });

  return <A, E>(effect: Effect.Effect<A, E>) => {
    const onDiskEntry = diskEntryForHook.getStore();

    return Effect.runPromiseWith(context)(
      effect.pipe(
        Effect.provideService(Tracer.Tracer, watched),
        Effect.provideService(FileSystem.FileSystem, fs),
        (body) =>
          onDiskEntry === undefined
            ? body
            : Effect.provideService(body, DiskEntry, onDiskEntry)
      )
    );
  };
});

/** How many times the store was scanned while `run` ran. */
const scansDuring = async (run: () => Promise<void>) => {
  const before = scans.length;
  await run();

  return scans.length - before;
};

/** A host read that never answers until the test lets it go; each read that meets it is signalled. */
const wedge = () => {
  const { promise, resolve } = Promise.withResolvers<true>();
  const met = entries();

  return {
    hold: async () => {
      met.entered();
      await promise;
    },
    next: met.next,
    release: () => resolve(true),
  };
};

/** How long a correct hook may take, in real time, to finish once its deadline passed: a bound for failing, never a wait. */
const SETTLE_MS = 5000;

/**
 * Advances only when the hook under test meets the expected wedge. For hooks
 * expected to answer immediately, leave virtual time at zero throughout.
 */
const virtualMillis = (
  hook: () => Promise<object> | Promise<void>,
  blocked?: Promise<true> | "disk"
) =>
  Effect.gen(function* timed() {
    const diskRead = Promise.withResolvers<true>();
    const started = yield* Clock.currentTimeMillis;

    const invoke =
      blocked === "disk"
        ? () => diskEntryForHook.run(() => diskRead.resolve(true), hook)
        : hook;

    const running = yield* Effect.promise(async () => {
      await invoke();
    }).pipe(Effect.forkChild);

    const returned = Fiber.join(running).pipe(Effect.as("returned" as const));

    // Each race starts its own watchdog: after a blocked read, the hook gets a fresh
    // wall-clock bound to finish once virtual time has reached the deadline.
    const realBound = wallSleep(SETTLE_MS).pipe(Effect.as("bound" as const));

    if (blocked !== undefined) {
      const first = yield* Effect.raceAllFirst([
        returned,
        Effect.promise(() =>
          blocked === "disk" ? diskRead.promise : blocked
        ).pipe(Effect.as("blocked" as const)),
        realBound,
      ]);

      if (first === "blocked") {
        yield* TestClock.adjust(HOOK_DEADLINE);
      } else {
        return first === "returned"
          ? Option.some((yield* Clock.currentTimeMillis) - started)
          : Option.none<number>();
      }
    }

    const done = yield* Effect.raceFirst(returned, realBound);

    return done === "returned"
      ? Option.some((yield* Clock.currentTimeMillis) - started)
      : Option.none<number>();
  });

/** Runs a hook on the test clock (`virtualMillis`), asserting it returned by HOOK_DEADLINE without scanning the store. */
const returnsInTime = (
  what: string,
  hook: () => Promise<object> | Promise<void>,
  blocked?: Promise<true> | "disk"
) =>
  Effect.gen(function* timed() {
    const before = scans.length;
    const took = yield* virtualMillis(hook, blocked);

    assert.ok(
      Option.exists(
        took,
        (millis) => millis <= Duration.toMillis(HOOK_DEADLINE)
      ),
      `${what} returned within ${Duration.format(HOOK_DEADLINE)} of the test clock (took ${Option.match(took, { onNone: () => "longer", onSome: (millis) => `${millis} ms` })})`
    );
    assert.equal(scans.length - before, 0, `${what}: no scan of the store`);

    return Option.getOrElse(took, () => Number.POSITIVE_INFINITY);
  });

/** Forgets the process's hint that `session` works on `seal`, as a restart of the server would. */
const forgetHints = (session: string, seal: string) =>
  runPromise(
    useProcessClaims((claims) =>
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
    ).pipe(Effect.provide(writerCapabilities))
  );

/** The seal `session` is hinted to now, if any. */
const hintOf = (session: string) =>
  useProcessClaims((claims) =>
    claims.sealHint(SessionIdSchema.make(session))
  ).pipe(Effect.provide(writerCapabilities));

/**
 * A plugin on the test clock over a fresh repository, its scans of the store watched and its disk wedgeable, and a review
 * its Liaison sealed with `input`.
 */
const sealedOnTestClock = (input: Readonly<Record<string, number>> = {}) =>
  Effect.gen(function* sealed() {
    yield* TestClock.setTime(START);
    const run = yield* watchedRunner;
    const h = yield* Effect.promise(() => harness(repo(), undefined, run));

    const { content } = yield* Effect.promise(() =>
      h.call("directorate_seal", { target: { kind: "local" }, ...input })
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

/** A Liaison launching an Auditor in session `sessionID`, as `permission.evaluate` hears it. */
const auditorLaunch = (sessionID: string) => ({
  action: "subagent",
  agent: "directorate_liaison",
  effect: "allow",
  message: "",
  resources: ["directorate_auditor"],
  sessionID,
});

/** The test clock moves past the review's 2-minute deadline, inside its grace period: locked, and not yet filed. */
const lockReview = TestClock.adjust("2 minutes").pipe(
  Effect.andThen(TestClock.adjust("1 second"))
);

test("permission.evaluate returns within 10 seconds when the host never answers, refusing a caller it could not name", () =>
  runPromise(
    Effect.gen(function* evaluate() {
      const { h, seal } = yield* sealedOnTestClock();
      const record = wedge();

      expectWarnings(
        /did not answer within the hook's 10s: the caller is refused/u
      );

      // A harness call that names no agent: the session's record is asked, and never comes.
      h.beforeGet(record.hold);
      const unnamed = permissionEvent(undefined, "directorate_read", seal);
      const hook = present(h.hooks["permission.evaluate"]);

      yield* returnsInTime(
        "permission.evaluate",
        () => hook(unnamed),
        record.next()
      );
      assert.equal(
        unnamed.effect,
        "deny",
        "a caller it could not name is refused"
      );

      record.release();
      h.beforeGet();
    }).pipe(unwedged, Effect.provide(TestClock.layer()))
  ));

for (const locked of [false, true]) {
  const which = locked ? "a locked" : "an unlocked";

  test(`a Directorate dispatch for ${which} review is decided at once from its live actor, even with the host and the disk wedged; one whose review cannot be confirmed within 10 seconds is refused, retryably`, () =>
    runPromise(
      Effect.gen(function* dispatch() {
        const { h, seal } = yield* sealedOnTestClock({ budget_minutes: 2 });
        const lead = h.S("lead");
        const marker = wedge();
        const hook = present(h.hooks["permission.evaluate"]);

        expectWarnings(
          /did not answer within the hook's 10s: the dispatch is refused until its review's budget is confirmed/u
        );

        if (locked) {
          yield* lockReview;
        }

        // The host and the disk never answer; the Liaison's hint names its review, whose actor runs here.
        h.beforeEntries(marker.hold);
        h.beforeGet(marker.hold);
        const release = wedgeDisk();

        const live = auditorLaunch(lead);

        const took = yield* returnsInTime("permission.evaluate", () =>
          hook(live)
        );

        assert.equal(took, 0, "decided at once: nothing waited");
        assert.equal(
          live.effect,
          locked ? "deny" : "allow",
          locked
            ? "a locked review refuses new Auditors"
            : "an unlocked review launches its Auditor"
        );

        // A restart lost the hint: the marker is read from the host, which answers, then the seal from the disk, which
        // does not.
        h.beforeEntries();
        h.beforeGet();
        yield* Effect.promise(() => forgetHints(lead, seal));

        const unconfirmed = auditorLaunch(lead);

        yield* returnsInTime(
          "permission.evaluate",
          () => hook(unconfirmed),
          "disk"
        );
        assert.equal(
          unconfirmed.effect,
          "deny",
          "a dispatch whose review could not be confirmed is refused, never waved through"
        );
        assert.match(
          unconfirmed.message,
          /could not confirm this review's budget within 10s[\s\S]*dispatch it again/u,
          "and says it may be tried again"
        );

        release();
        marker.release();
      }).pipe(unwedged, Effect.provide(TestClock.layer()))
    ));

  test(`a Directorate agent's request for ${which} review is built at once from its live actor, even with the host and the disk wedged; one whose review cannot be resolved within 10 seconds is built as at lockdown`, () =>
    runPromise(
      Effect.gen(function* prefix() {
        const { h, seal } = yield* sealedOnTestClock({ budget_minutes: 2 });
        const lead = h.S("lead");
        const marker = wedge();

        expectWarnings(
          /did not answer within the hook's 10s: the request offers only the tools kept at lockdown/u
        );

        if (locked) {
          yield* lockReview;
        }

        // The Liaison's earlier request froze its review's settings line, as its first request does.
        yield* Effect.promise(() =>
          present(h.hooks["session.context"])(
            requestOf(lead, "directorate_liaison")
          )
        );

        h.beforeEntries(marker.hold);
        h.beforeGet(marker.hold);
        const release = wedgeDisk();

        for (const kind of ["context", "compaction", "generate"] as const) {
          const hook = present(h.hooks[`session.${kind}`]);

          const request = requestOf(lead, "directorate_liaison", {
            bash: {},
            directorate_report: {},
          });

          const took = yield* returnsInTime(`session.${kind}`, () =>
            hook(request)
          );

          assert.equal(took, 0, `${kind}: built at once`);
          assert.deepEqual(
            Object.keys(request.tools),
            locked ? ["directorate_report"] : ["bash", "directorate_report"],
            `${kind}: ${locked ? "only the tools kept at lockdown" : "every tool"}`
          );
          assert.equal(
            request.system.some((part) =>
              part.text.includes("DIRECTORATE // LOCKDOWN")
            ),
            locked,
            `${kind}: the lockdown notice only once locked`
          );
        }

        // The hint is lost; the marker is read from the host, which answers, then the seal from the disk, which does not.
        h.beforeEntries();
        h.beforeGet();
        yield* Effect.promise(() => forgetHints(lead, seal));

        for (const kind of ["context", "compaction", "generate"] as const) {
          const hook = present(h.hooks[`session.${kind}`]);

          const request = requestOf(lead, "directorate_liaison", {
            bash: {},
            directorate_report: {},
          });

          yield* returnsInTime(`session.${kind}`, () => hook(request), "disk");

          assert.deepEqual(
            Object.keys(request.tools),
            ["directorate_report"],
            `${kind}: a review not resolved in time offers only the tools kept at lockdown`
          );
          assert.match(
            request.system.map((part) => part.text).join("\n"),
            /budget could not be confirmed in time for this request/u,
            `${kind}: and says why`
          );
        }

        release();
        marker.release();
      }).pipe(unwedged, Effect.provide(TestClock.layer()))
    ));
}

test("a dispatch whose request names no agent is judged by the session's agent: a Directorate agent's launch of any subagent is refused when its review cannot be confirmed within 10 seconds; another agent's is never refused because a lookup timed out", () => {
  /** The session this test names an agent for, in the host's record shared across tests: its entry goes at the end. */
  let named = Option.none<string>();

  return runPromise(
    Effect.gen(function* unnamed() {
      const { h, seal } = yield* sealedOnTestClock();
      const other = h.S("other");
      const hook = present(h.hooks["permission.evaluate"]);

      expectWarnings(
        /did not answer within the hook's 10s: the dispatch is refused until its review's budget is confirmed/u,
        /did not answer within the hook's 10s: the host's own rules decide the launch/u
      );

      // The Liaison's session, its request naming no agent: the host names the Liaison, the hint is gone, and the disk
      // never answers.
      const lead = h.S("lead");
      testWorld().sessionAgents.set(lead, "directorate_liaison");
      named = Option.some(lead);
      const release = wedgeDisk();
      yield* Effect.promise(() => forgetHints(lead, seal));

      const directorate = {
        action: "subagent",
        agent: undefined,
        effect: "allow",
        message: "",
        resources: ["general"],
        sessionID: lead,
      };

      yield* returnsInTime(
        "permission.evaluate",
        () => hook(directorate),
        "disk"
      );
      assert.equal(
        directorate.effect,
        "deny",
        "a Directorate agent's launch is refused when its review could not be confirmed, though the request named no agent"
      );
      release();

      // Another session, its request naming no agent: the host never hands its record over, nor its marker.
      const record = wedge();
      h.beforeGet(record.hold);
      h.beforeEntries(record.hold);

      const outside = {
        action: "subagent",
        agent: undefined,
        effect: "allow",
        message: "",
        resources: ["general"],
        sessionID: other,
      };

      yield* returnsInTime(
        "permission.evaluate",
        () => hook(outside),
        record.next()
      );
      assert.equal(
        outside.effect,
        "allow",
        "an agent the hook could not name is not taken for a Directorate one: the host's own rules decide"
      );

      record.release();
      h.beforeGet();
      h.beforeEntries();
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (Option.isSome(named)) {
            testWorld().sessionAgents.delete(named.value);
          }
        })
      ),
      unwedged,
      Effect.provide(TestClock.layer())
    )
  );
});

test("a session outside The Directorate keeps the host's rules when the host and the disk never answer: its request is untouched, and a launch past the deadline is the host's to decide", () =>
  runPromise(
    Effect.gen(function* outside() {
      const { h } = yield* sealedOnTestClock();
      const marker = wedge();
      const other = h.S("other");

      expectWarnings(
        /did not answer within the hook's 10s: the host's own rules decide the launch/u
      );

      h.beforeEntries(marker.hold);
      h.beforeGet(marker.hold);
      const release = wedgeDisk();

      const request = requestOf(other, "build", { bash: {} });
      const hook = present(h.hooks["session.generate"]);

      yield* returnsInTime(
        "session.generate",
        () => hook(request),
        marker.next()
      );
      assert.deepEqual(Object.keys(request.tools), ["bash"]);
      assert.deepEqual(request.system, []);

      // A non-Directorate agent in a session with no review launches a non-Directorate subagent: its marker is asked, and
      // never comes; past the deadline the host's own rules decide, as before.
      const launch = {
        action: "subagent",
        agent: "build",
        effect: "allow",
        resources: ["general"],
        sessionID: other,
      };

      yield* returnsInTime(
        "permission.evaluate",
        () => present(h.hooks["permission.evaluate"])(launch),
        marker.next()
      );
      assert.equal(launch.effect, "allow");

      release();
      marker.release();
    }).pipe(unwedged, Effect.provide(TestClock.layer()))
  ));

test("the Liaison's settings line read from a disk that never answers returns within 10 seconds, without the line", () =>
  runPromise(
    Effect.gen(function* settingsLine() {
      const { h } = yield* sealedOnTestClock();

      expectWarnings(
        /did not answer within the hook's 10s: the request goes without a settings line/u
      );

      // A Liaison with no review: its settings are read unfrozen, from the disk.
      const release = wedgeDisk();
      const request = requestOf(h.S("fresh"), "directorate_liaison");

      yield* returnsInTime(
        "session.context",
        () => present(h.hooks["session.context"])(request),
        "disk"
      );
      assert.equal(
        request.system.some((part) =>
          part.text.startsWith("[directorate settings]")
        ),
        false,
        "no settings line"
      );

      release();
    }).pipe(unwedged, Effect.provide(TestClock.layer()))
  ));

test("the ship loop's context and idle hooks return within 10 seconds when plugin storage never answers", () =>
  runPromise(
    Effect.gen(function* ship() {
      const { h } = yield* sealedOnTestClock();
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

      yield* returnsInTime(
        "session.context",
        () => context(request),
        stored.next()
      );
      assert.deepEqual(request.messages, [], "the request as it came");

      yield* returnsInTime(
        "session.experimental.idle",
        () =>
          h.idle("lead", [
            {
              agent: "directorate_liaison",
              childSessionID: Session.ID.make(h.S("worker")),
              description: "a review",
              kind: "subagent",
              sessionID: Session.ID.make(lead),
            },
          ]),
        stored.next()
      );

      stored.release();
      h.beforeStorageGet();
    }).pipe(unwedged, Effect.provide(TestClock.layer()))
  ));

test("the subagent hooks return within 10 seconds when the host never answers: the launch goes as sent, and its result is left to the review's reconciliation", () =>
  runPromise(
    Effect.gen(function* subagent() {
      const { h, seal } = yield* sealedOnTestClock();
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

      yield* returnsInTime(
        "tool.execute.before",
        () => before(launch),
        marker.next()
      );
      assert.equal(
        launch.input.description,
        "as sent",
        "the launch goes as the host sent it"
      );

      yield* returnsInTime("tool.execute.after", returned, marker.next());

      marker.release();
      h.beforeEntries();
    }).pipe(unwedged, Effect.provide(TestClock.layer()))
  ));

test("the subagent hooks return within 10 seconds when the disk never answers: a resumed child's tool call, and a result for a reported review's launch", () =>
  runPromise(
    Effect.gen(function* subagentDisk() {
      const { h } = yield* sealedOnTestClock();

      expectWarnings(
        /did not answer within the hook's 10s: its next tool call marks it running/u
      );

      // An Auditor whose run completed calls a tool again: its seal is read from the disk, which never answers.
      const returned = yield* Effect.promise(() =>
        h.launch("c1", "directorate_auditor", "question: q1", "a", "completed")
      );

      yield* Effect.promise(returned);

      const release = wedgeDisk();
      const before = present(h.hooks["tool.execute.before"]);

      yield* returnsInTime(
        "tool.execute.before",
        () =>
          before({
            agent: "directorate_auditor",
            id: "c-read",
            input: null,
            sessionID: h.S("a"),
            tool: "read",
          }),
        "disk"
      );

      release();
    }).pipe(unwedged, Effect.provide(TestClock.layer()))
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

  // The review adopts the rewrite, as it adopts any out-of-band change to its stored seal, before its next command (a
  // note, which a locked review still takes): its live actor, which a hook asks first, then holds the locked seal.
  await first.call(
    "directorate_note",
    { kind: "assumption", seal, text: "adopt the rewrite" },
    "directorate_liaison",
    "next"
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
