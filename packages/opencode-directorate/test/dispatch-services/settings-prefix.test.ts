import { afterAll, afterEach, test } from "bun:test";
// The Liaison's `[directorate settings]` line, through the session prefix hook: frozen by its open review's actor once
// read (Review.open.settings), but a failed read is not frozen; requests during a load share it; it is served while the
// review is busy with a command; and filing discards it, a load in flight included, so nothing is frozen after filing.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Plugin } from "@opencode/plugin/effect";
import type { SessionContext } from "@opencode/plugin/effect/session";
import {
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
} from "effect";

import { platformLayer } from "../../src/composition.ts";
import { Liaison } from "../../src/feature/agents/agent.ts";
import type { Settings } from "../../src/feature/settings/file.ts";
import { SettingsStore } from "../../src/feature/settings/settings.ts";
import { settingsUnavailable } from "../../src/feature/settings/store.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { MailroomTelemetry } from "../../src/platform/mailroom.ts";
import { Host } from "../../src/platform/platform.ts";
import type { Mailroom } from "../../src/platform/platform.ts";
import { Records } from "../../src/records/records.ts";
import { Seal } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import {
  BackgroundWrite,
  ReviewDoor,
  SessionRouting,
} from "../../src/seal/seal.ts";
import { reviewLayer } from "../../src/workflow/review/bureau.ts";
import { sessionPrefix } from "../../src/workflow/review/review.ts";
import { SettingsLine } from "../../src/workflow/review/settings-line.ts";
import { isolatedEnv } from "../env.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const root = mkdtempSync(path.join(tmpdir(), "directorate-settings-prefix-"));

afterAll(() => rmSync(root, { force: true, recursive: true }));

const LEAD = SessionIdSchema.make("ses_prefix-lead");

/** The reviews here start now, in real time: their budget never runs out during a test. */
const T0 = DateTime.makeUnsafe(Date.now());

let unique = 0;

/** One settings read: what it hands back, or that it fails. */
type Read = Settings | Error;

/** A session prefix hook as the host calls it. */
type Hook = (event: SessionContext) => Effect.Effect<void>;

/**
 * The prefix hook over a live bureau whose settings reads take turns from `reads`: each read takes the next one, after
 * `gate` (if given) lets it go. Every layer gets this file's own isolated environment.
 */
const prefixed = <A, E>(
  reads: Queue.Queue<Effect.Effect<Read>>,
  body: (env: {
    readonly push: () => Effect.Effect<string[]>;
    readonly seal: Seal;
  }) => Effect.Effect<
    A,
    E,
    ReviewDoor | SettingsLine | Records | Mailroom | MailroomTelemetry
  >
) => {
  const hooks = new Map<string, Hook>();

  // SAFETY: the prefix reaches only the session records, instruction entries, and hook registration below.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: root },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({
          agent: Liaison.id,
          id: sessionID,
          location: { directory: root },
          time: {},
        }),
      hook: (kind: string, fn: Hook) =>
        Effect.sync(() => {
          hooks.set(kind, fn);
        }),
      instructions: {
        entry: {
          list: () => Effect.succeed([]),
          put: () => Effect.void,
          remove: () => Effect.void,
        },
      },
      interrupt: () => Effect.void,
    },
  });

  const store = SettingsStore.of({
    // SAFETY: the prefix only loads settings.
    ...(Object.create(null) as SettingsStore["Service"]),
    load: () =>
      Queue.take(reads).pipe(
        Effect.flatten,
        Effect.filterOrFail(
          (read): read is Settings => !(read instanceof Error),
          (read) =>
            settingsUnavailable(
              "Cannot read",
              read instanceof Error ? read : new Error("unreadable")
            )
        ),
        Effect.map((settings) => ({
          effective: settings,
          files: {},
          global: settings,
          project: {},
        }))
      ),
  });

  const layer = reviewLayer.pipe(
    Layer.provideMerge(Layer.succeed(Host, host)),
    Layer.provideMerge(Layer.succeed(SettingsStore, store)),
    Layer.provideMerge(platformLayer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord(
          isolatedEnv(root, path.join(root, "directorate.json"))
        )
      )
    )
  );

  return runPromise(
    Effect.gen(function* prefix() {
      yield* sessionPrefix();
      const records = yield* Records;
      assert.ok(records.root.startsWith(root), "only this file's state root");

      const id = SealIdSchema.make(
        `directorate-20260505090000-${(unique += 1).toString(16).padStart(6, "0")}`
      );

      const seal = bareSeal({
        budgetMinutes: 600,
        createdAt: T0,
        deadline: DateTime.add(T0, { hours: 10 }),
        id,
        ownerSession: LEAD,
        repo: root,
      });

      yield* records.create(
        id,
        records.commit(id, { ledger: emptyLedger, out: undefined, seal })
      );
      yield* SessionRouting.use((routing) => routing.hintSession(LEAD, id));
      yield* ReviewDoor.use((door) =>
        door.mutate(id, BackgroundWrite.make({}), () =>
          Effect.succeed({ out: undefined })
        )
      );

      const hook = hooks.get("context");
      assert.ok(hook);

      /** One model request's prefix: what the hook pushes onto its system prompt. */
      const push = () =>
        Effect.gen(function* pushed() {
          const system: { text: string; type: string }[] = [];

          // SAFETY: the hook reads only the agent, the session, the system prompt it appends to, and the tools.
          const event = Object.assign(Object.create(null) as SessionContext, {
            agent: Liaison.id,
            sessionID: LEAD,
            system,
            tools: {},
          });

          yield* hook(event);

          return system.map((s) => s.text);
        });

      const out = yield* body({ push, seal });
      assert.equal(
        yield* (yield* MailroomTelemetry).deadLetters,
        0,
        "no dead letters"
      );

      return out;
    }).pipe(Effect.provide(layer), Effect.scoped)
  );
};

const read = (settings: Read) => Effect.succeed(settings);

test("an unreadable settings file is shown for one request, not frozen for the review", async () => {
  const reads = Effect.runSync(Queue.unbounded<Effect.Effect<Read>>());

  for (const next of [
    new Error("busy disk"),
    { mode: "full" },
    { mode: "code-quality" },
  ] satisfies Read[]) {
    Effect.runSync(Queue.offer(reads, read(next)));
  }

  await prefixed(reads, ({ push }) =>
    Effect.gen(function* unreadable() {
      assert.deepEqual(yield* push(), [
        "[directorate settings] unreadable: Cannot read: busy disk",
      ]);
      assert.deepEqual(yield* push(), ["[directorate settings] mode full"]);
      assert.deepEqual(
        yield* push(),
        ["[directorate settings] mode full"],
        "a line that was read stays frozen for the review"
      );
      assert.equal(yield* Queue.size(reads), 1, "the third read never ran");
    })
  );
});

for (const frozen of [{ mode: "full" }, {}] satisfies Settings[]) {
  test(`requests during a load share it, and it freezes ${frozen.mode ?? "no settings line"}`, async () => {
    const reads = Effect.runSync(Queue.unbounded<Effect.Effect<Read>>());
    const started = Deferred.makeUnsafe<true>();
    const release = Deferred.makeUnsafe<true>();

    Effect.runSync(
      Queue.offer(
        reads,
        Deferred.succeed(started, true).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(frozen)
        )
      )
    );
    Effect.runSync(Queue.offer(reads, read({ mode: "code-quality" })));

    await prefixed(reads, ({ push }) =>
      Effect.gen(function* shared() {
        const expected = frozen.mode
          ? ["[directorate settings] mode full"]
          : [];

        const first = yield* Effect.forkChild(push());
        yield* Deferred.await(started);
        const second = yield* Effect.forkChild(push());
        yield* Effect.yieldNow;
        yield* Deferred.succeed(release, true);

        assert.deepEqual(yield* Fiber.join(first), expected);
        assert.deepEqual(yield* Fiber.join(second), expected);
        assert.deepEqual(yield* push(), expected);
        assert.equal(yield* Queue.size(reads), 1, "one read for all three");
      })
    );
  });
}

test("the line is served while the review is busy with a command", async () => {
  const reads = Effect.runSync(Queue.unbounded<Effect.Effect<Read>>());
  Effect.runSync(Queue.offer(reads, read({ mode: "full" })));

  await prefixed(reads, ({ push, seal }) =>
    Effect.gen(function* busy() {
      const door = yield* ReviewDoor;
      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();

      // A command holds the review's `work` busy, as a wake does while the host admits it.
      const command = yield* door
        .mutate(seal.id, BackgroundWrite.make({}), () =>
          Deferred.succeed(entered, true).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ out: undefined })
          )
        )
        .pipe(Effect.forkChild);

      yield* Deferred.await(entered);
      assert.deepEqual(yield* push(), ["[directorate settings] mode full"]);
      yield* Deferred.succeed(release, true);
      yield* Fiber.join(command);
    })
  );
});

test("a busy Review serves its frozen settings directly, then filing restores the unfrozen fallback", async () => {
  const reads = Effect.runSync(Queue.unbounded<Effect.Effect<Read>>());
  Effect.runSync(Queue.offer(reads, read({ mode: "full" })));
  Effect.runSync(Queue.offer(reads, read({ mode: "code-quality" })));

  await prefixed(reads, ({ push, seal }) =>
    Effect.gen(function* busy() {
      const door = yield* ReviewDoor;
      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();

      // A command holds the review's `work` busy, as a wake does while the host admits it.
      const command = yield* door
        .mutate(seal.id, BackgroundWrite.make({}), (review) =>
          Deferred.succeed(entered, true).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({
              out: undefined,
              report: "# Directive",
              seal: Seal.make({ ...review.seal, reportedAt: T0 }),
            })
          )
        )
        .pipe(Effect.forkChild);

      yield* Deferred.await(entered);

      const [first, second, remaining] = yield* Effect.all([
        push(),
        push(),
        Queue.size(reads),
      ]).pipe(Effect.ensuring(Deferred.succeed(release, true)));

      yield* Fiber.join(command);
      assert.deepEqual(first, ["[directorate settings] mode full"]);
      assert.deepEqual(second, ["[directorate settings] mode full"]);
      assert.equal(remaining, 1, "busy replies did not use the fallback read");
      assert.deepEqual(yield* push(), [
        "[directorate settings] mode code-quality",
      ]);
    })
  );
});

test("filing cancels a load in flight and discards the frozen line: nothing is frozen after filing", async () => {
  const reads = Effect.runSync(Queue.unbounded<Effect.Effect<Read>>());
  const started = Deferred.makeUnsafe<true>();

  // The first read never finishes on its own: filing must end it.
  Effect.runSync(
    Queue.offer(
      reads,
      Deferred.succeed(started, true).pipe(
        Effect.andThen(Effect.never),
        Effect.as({ mode: "full" })
      )
    )
  );

  for (const next of [
    { mode: "code-quality" },
    { mode: "default" },
  ] satisfies Read[]) {
    Effect.runSync(Queue.offer(reads, read(next)));
  }

  await prefixed(reads, ({ push, seal }) =>
    Effect.gen(function* filed() {
      const door = yield* ReviewDoor;
      const line = yield* SettingsLine;

      const waiting = yield* Effect.forkChild(push());
      yield* Deferred.await(started);

      yield* door.mutate(seal.id, BackgroundWrite.make({}), (review) =>
        Effect.succeed({
          out: undefined,
          report: "# Directive",
          seal: Seal.make({ ...review.seal, reportedAt: T0 }),
        })
      );

      // The waiting request is answered unfrozen at once: the next read, not the cancelled one.
      assert.deepEqual(yield* Fiber.join(waiting), [
        "[directorate settings] mode code-quality",
      ]);

      // The reported review serves no frozen line, and the Liaison's next request reads its settings again.
      assert.ok(Option.isNone(yield* line.settingsLine(seal.id)));
      assert.deepEqual(yield* push(), ["[directorate settings] mode default"]);
      assert.equal(yield* Queue.size(reads), 0);
    })
  );
});
