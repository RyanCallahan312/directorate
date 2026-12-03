// Lockless reads (plan R6): a read serves the live actor's seal where this activation holds the review, and the stored
// seal elsewhere, claiming nothing: a read from another Location never takes the review over.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Plugin } from "@opencode/plugin/effect";
import { DateTime, Deferred, Effect, Fiber, Layer, Option } from "effect";

import { platformLayer } from "../../src/composition.ts";
import { Actor } from "../../src/feature/agents/agent.ts";
import { reviewClaim } from "../../src/platform/claims.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { Host } from "../../src/platform/platform.ts";
import { Records } from "../../src/records/records.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import {
  BackgroundWrite,
  ReviewDoor,
  SessionRouting,
  ToolCall,
} from "../../src/seal/seal.ts";
import { reviewLayer } from "../../src/workflow/review/bureau.ts";
import { SettingsLine } from "../../src/workflow/review/settings-line.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import {
  harness,
  orTestEnd,
  present,
  repo,
  sealOf,
  state as stateDir,
  stateConfig,
} from "../harness.ts";
import { runPromise } from "../logs.ts";
import { useProcessClaims, writerCapabilities } from "../process-claims.ts";

/** A host whose sessions record nothing and whose settings reads succeed: the reads below reach only these. */
const quietHost = () =>
  // SAFETY: the reads below touch only the session domain here.
  Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: stateDir },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({
          agent: "directorate_liaison",
          id: sessionID,
          location: { directory: stateDir },
          time: {},
        }),
      instructions: {
        entry: {
          list: () => Effect.succeed([]),
          put: () => Effect.void,
          remove: () => Effect.void,
        },
      },
      interrupt: () => Effect.void,
      synthetic: () => Effect.void,
    },
  });

const holderOf = (seal: string) =>
  runPromise(
    useProcessClaims((claims) =>
      claims.holderOf(reviewClaim(SealIdSchema.make(seal)))
    ).pipe(Effect.provide(writerCapabilities))
  );

test("a read from another Location serves the stored seal and leaves the review with the activation that holds it", async () => {
  // One Liaison session, seen by two Locations (its review is the first one's).
  const here = await harness(repo(), "lockless");
  const there = await harness(repo(), "lockless");

  const sealed = await here.call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);

  await here.call("directorate_diff", { seal });
  const holder = await holderOf(seal);
  assert.ok(holder, "the review's actor runs where it was sealed");

  const waited = await there.call("directorate_wait", { seal });

  assert.match(
    waited.content,
    /No Auditor, Seat, or Compliance runs are running/u
  );
  assert.deepEqual(await holderOf(seal), holder, "nothing changed hands");
});

test("every lockless read from another Location (the reading tools, the ledger list, permissions, the session prefix) leaves the review where it is held", async () => {
  const here = await harness(repo(), "lockless-all");
  const there = await harness(repo(), "lockless-all");

  const sealed = await here.call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);

  await here.call("directorate_diff", { seal });
  const holder = await holderOf(seal);
  assert.ok(holder, "the review's actor runs where it was sealed");

  await there.call("directorate_read", { path: "src/a.ts", seal });
  await there.call("directorate_ls", { seal });
  await there.call("directorate_grep", { pattern: "div", seal });
  await there.call("directorate_history", { kind: "log", seal });
  await there.call("directorate_ledger_list", { seal });
  await present(there.hooks["permission.evaluate"])({
    action: "read",
    resources: ["src/a.ts"],
    sessionID: there.S("lead"),
  });
  await there.modelContext(there.S("lead"));

  assert.deepEqual(await holderOf(seal), holder, "nothing changed hands");
});

test("lockless reads answer at once while the review's actor is busy in a long command", () =>
  runPromise(
    Effect.gen(function* busy() {
      const services = yield* Layer.build(
        reviewLayer.pipe(
          Layer.provideMerge(Layer.succeed(Host, quietHost())),
          Layer.provideMerge(platformLayer),
          // Every root and the settings file under the harness's temporary directory.
          Layer.provide(stateConfig)
        )
      );

      const lead = SessionIdSchema.make("ses_lockless-lead");
      const seal = SealIdSchema.make("directorate-20260909090000-b05e1d");
      const now = DateTime.makeUnsafe("2026-09-09T09:00:00.000Z");

      yield* Records.use((store) =>
        store.create(
          seal,
          store.saveBoth(
            bareSeal({
              budgetMinutes: 60,
              createdAt: now,
              deadline: DateTime.add(now, { minutes: 60 }),
              id: seal,
              ownerSession: lead,
            }),
            emptyLedger
          )
        )
      ).pipe(Effect.provide(services));

      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();

      // A command holds the review's actor in `transacting` until released.
      const writing = yield* ReviewDoor.use((door) =>
        door.mutate(seal, BackgroundWrite.make({}), () =>
          Deferred.succeed(entered, true).pipe(
            Effect.andThen(orTestEnd(Deferred.await(release))),
            Effect.as({ out: undefined })
          )
        )
      ).pipe(Effect.provide(services), Effect.forkChild);

      yield* Deferred.await(entered);

      // What the reading tools, directorate_wait, permissions, and the session prefix read, while it is held.
      const answered = yield* Effect.all(
        [
          ReviewDoor.use((door) => door.sealFor(lead, seal)),
          SessionRouting.use((routing) => routing.active(lead)),
          ReviewDoor.use((door) =>
            door.read(
              seal,
              ToolCall.make({
                actor: Actor.make({
                  agent: "directorate_liaison",
                  session: lead,
                }),
                callers: "owner",
                lockdown: "exempt",
                tool: "directorate_wait",
              }),
              Effect.succeed
            )
          ),
          SettingsLine.use((line) => line.settingsLine(seal)),
        ],
        { concurrency: "unbounded" }
      ).pipe(Effect.provide(services), Effect.timeoutOption("1 second"));

      assert.ok(
        Option.isSome(answered),
        "the reads did not wait for the command"
      );
      yield* Deferred.succeed(release, true);
      yield* Fiber.join(writing);
    }).pipe(Effect.scoped)
  ));
