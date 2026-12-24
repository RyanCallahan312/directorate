import { spyOn, test } from "bun:test";
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { createEffectActor, createEffectLogic, waitFor } from "@xstate/effect";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  Scope,
} from "effect";
import { TestClock } from "effect/testing";
import type { EventObject, EventRejection, SnapshotFrom } from "xstate";

import {
  nodeProcessIdentity,
  ProcessIdentity,
} from "../../src/platform/process-identity.ts";
import { ServerLease } from "../../src/records/lease.ts";
import { LEASE_FILE } from "../../src/records/lease/file.ts";
import { holdingMachine } from "../../src/records/lease/machine.ts";
import {
  BeatOutputSchema,
  LeaseGranted,
  LeaseInputSchema,
  HeldElsewhere,
  LeaseUnplaced,
  PlaceOutputSchema,
  Placed,
} from "../../src/records/lease/protocol.ts";
import { LeaseTokenSchema } from "../../src/records/lease/token.ts";
import { StateRoot } from "../../src/records/state-root.ts";
import { runPromise } from "../logs.ts";
import { checkInput, coverage, observe } from "../machine-routing.ts";
import * as scratch from "../scratch.ts";

const AT = 1_800_000_000_000;
const HEARTBEAT_MS = 15_000;

type Snapshot = SnapshotFrom<typeof holdingMachine>;

test("routing: releasing during placement vacates a late grant before stopping", async () => {
  await runPromise(
    Effect.gen(function* releaseWhilePlacing() {
      const witness = coverage(holdingMachine);
      const placement = yield* Deferred.make<Placed>();
      const vacating = yield* Deferred.make<undefined>();
      const vacated = yield* Deferred.make<undefined>();

      const input = {
        root: "/routing",
        token: LeaseTokenSchema.make("late-grant"),
      };

      const machine = holdingMachine.provide({
        actions: {
          lose: () =>
            Effect.sync(() => {
              throw new Error("release must not signal lease loss");
            }),
        },
        actors: {
          beat: createEffectLogic({
            effect: Effect.sync(() => {
              throw new Error(
                "a late grant must be vacated before any heartbeat"
              );
            }),
            schemas: { input: LeaseInputSchema, output: BeatOutputSchema },
          }),
          place: createEffectLogic({
            effect: Deferred.await(placement),
            schemas: { input: LeaseInputSchema, output: PlaceOutputSchema },
          }),
          vacate: createEffectLogic({
            effect: Deferred.succeed(vacating, undefined).pipe(
              Effect.andThen(Deferred.await(vacated))
            ),
            schemas: { input: LeaseInputSchema },
          }),
        },
      });

      checkInput(holdingMachine, input);
      const actor = yield* createEffectActor(machine, { input });
      const trace = observe(actor, witness);
      yield* Effect.addFinalizer(() => Effect.sync(trace.close));

      assert.ok(actor.getSnapshot().matches({ placing: "awaiting" }));
      const after = yield* trace.send({ type: "RELEASE" });
      assert.ok(after.matches({ placing: "releasing" }));
      yield* Deferred.succeed(placement, Placed.make({}));
      yield* Deferred.await(vacating);
      assert.ok(actor.getSnapshot().matches("releasing"));
      yield* Deferred.succeed(vacated, undefined);
      yield* waitFor(actor, (snapshot) => snapshot.matches("released"));
      trace.assertNoRejections();
      witness.assertComplete();
    }).pipe(Effect.scoped)
  );
});

const server = (root: string) =>
  Effect.service(ServerLease).pipe(
    Effect.provide(
      ServerLease.layer.pipe(
        Layer.provide(Layer.merge(StateRoot.layer, nodeProcessIdentity)),
        Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: root })
          )
        )
      )
    )
  );

test("routing: real lease placement, heartbeat, final release, loss and refused placement", async () => {
  await runPromise(
    Effect.gen(function* holdingRouting() {
      const files = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const identity = yield* ProcessIdentity;
      const dir = yield* scratch.makeScratchDir("directorate-routing-lease-");
      const normal = paths.join(dir, "normal");
      const lost = paths.join(dir, "lost");
      const foreign = paths.join(dir, "foreign");
      const blocked = paths.join(dir, "blocked");
      const witness = coverage(holdingMachine);
      const events: EventObject[] = [];

      const traces = new Map<string, Snapshot[]>([
        [normal, []],
        [lost, []],
        [foreign, []],
        [blocked, []],
      ]);

      const refreshed = yield* Deferred.make<undefined>();

      const releasing = yield* Deferred.make<{
        before: Snapshot;
        after: Snapshot;
        actions: number;
      }>();

      let releases = 0;
      const file = paths.join(normal, LEASE_FILE);
      const letters: EventRejection[] = [];
      const listeners: (() => void)[] = [];

      const transition: (
        ...args: Parameters<typeof holdingMachine.transition>
      ) => [Snapshot, unknown[]] =
        holdingMachine.transition.bind(holdingMachine);

      // Observe the real private Placed completion without replacing its desk or constructing a result.
      const spy = spyOn(holdingMachine, "transition").mockImplementation(
        (...args: Parameters<typeof transition>) => {
          const result = transition(...args);
          const [before, event, scope] = args;
          const [after, effects] = result;
          const trace = traces.get(before.context.root);

          if (trace) {
            if (trace.length === 0) {
              trace.push(before);

              if (scope) {
                const subscription = scope.system.onRejectedEvent((letter) => {
                  letters.push(letter);
                });

                listeners.push(() => {
                  subscription.unsubscribe();
                });
              }
            }

            trace.push(after);
            events.push(event);

            if (event.type === "RELEASE") {
              releases += 1;
              Deferred.doneUnsafe(
                releasing,
                Effect.succeed({ actions: effects.length, after, before })
              );
            }

            if (
              before.context.root === normal &&
              before.matches("beating") &&
              after.matches("holding")
            ) {
              Deferred.doneUnsafe(refreshed, Effect.undefined);
            }
          }

          return result;
        }
      );

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          spy.mockRestore();

          for (const unsubscribe of listeners) {
            unsubscribe();
          }
        })
      );
      yield* TestClock.setTime(AT);

      const lease = yield* server(normal);
      assert.deepEqual(lease.roots, [normal]);
      const scope = yield* Scope.fork(yield* Effect.scope);
      const grant = yield* lease.acquire.pipe(Scope.provide(scope));
      assert.ok(Schema.is(LeaseGranted)(grant));

      const modified = files
        .stat(file)
        .pipe(Effect.map((info) => Option.getOrThrow(info.mtime).getTime()));

      const mtime = yield* modified;
      yield* TestClock.adjust(HEARTBEAT_MS);
      yield* Deferred.await(refreshed);
      assert.ok((yield* modified) > mtime);

      // The last scope closes after a real heartbeat renews the lease.
      const closed = yield* Scope.close(scope, Exit.void).pipe(
        Effect.forkChild
      );

      const release = yield* Deferred.await(releasing);
      const handled = release.before !== release.after || release.actions > 0;

      if (!handled) {
        // If release was dropped, let the real heartbeat retire the holding before asserting.
        yield* files.remove(file);
        yield* TestClock.adjust(HEARTBEAT_MS);
      }

      yield* Fiber.join(closed);
      assert.ok(handled, "Holding silently dropped RELEASE");
      assert.equal(
        yield* files.exists(file),
        false,
        "last lease release must vacate its file"
      );

      const other = yield* server(lost);
      const owned = yield* Scope.fork(yield* Effect.scope);
      const grantLost = yield* other.acquire.pipe(Scope.provide(owned));
      assert.ok(Schema.is(LeaseGranted)(grantLost));
      yield* files.remove(paths.join(lost, LEASE_FILE));
      yield* TestClock.adjust(HEARTBEAT_MS);
      yield* other.lost(grantLost);
      yield* Scope.close(owned, Exit.void);

      const foreignFile = paths.join(foreign, LEASE_FILE);
      yield* files.makeDirectory(foreign);
      yield* files.writeFileString(
        foreignFile,
        JSON.stringify({
          acquiredAt: AT + 2 * HEARTBEAT_MS,
          host: identity.host,
          pid: process.ppid,
          token: "foreign",
        })
      );
      const now = new Date(AT + 2 * HEARTBEAT_MS);
      yield* files.utimes(foreignFile, now, now);
      const refused = yield* (yield* server(foreign)).acquire;
      assert.ok(Schema.is(HeldElsewhere)(refused));
      assert.equal(refused.pid, process.ppid);

      yield* files.writeFileString(blocked, "not a directory");
      const failure = yield* Effect.flip((yield* server(blocked)).acquire);
      assert.ok(Schema.is(LeaseUnplaced)(failure));
      assert.deepEqual(
        letters.map(({ event, reason }) => ({ reason, type: event.type })),
        [],
        "Holding rejected events"
      );

      assert.equal(releases, 1, "exactly one external RELEASE");

      assert.equal(traces.get(normal)?.[0]?.context.token, grant.token);
      assert.equal(traces.get(lost)?.[0]?.context.token, grantLost.token);

      for (const [root, snapshots] of traces) {
        const [first] = snapshots;
        assert.ok(first);
        checkInput(holdingMachine, { root, token: first.context.token });
        assert.equal(snapshots.at(-1)?.status, "done");

        for (const snapshot of snapshots) {
          assert.notEqual(
            snapshot.status,
            "error",
            `Holding errored for ${root}`
          );
          assert.equal(snapshot.context.token, first.context.token);
          witness.record(snapshot);
        }
      }

      for (const event of events) {
        witness.recordEvent(event);
      }

      witness.assertComplete();
    }).pipe(
      Effect.scoped,
      Effect.provide([
        TestClock.layer(),
        NodeFileSystem.layer,
        NodePath.layer,
        nodeProcessIdentity,
      ])
    )
  );
});
