import assert from "node:assert/strict";
import { test } from "node:test";

import { Location } from "@opencode/schema/location";
import { Session } from "@opencode/schema/session";
import {
  Context,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schema,
  Scope,
} from "effect";
import { TestClock } from "effect/testing";

import { Host } from "../../src/platform/host.ts";
import { AskTimedOut, WriterStopped } from "../../src/platform/mailroom.ts";
import { locationKey, ProcessIdentity } from "../../src/platform/platform.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { bureauLayer } from "../../src/workflow/review/bureau.ts";
import { ShipIdSchema } from "../../src/workflow/review/ship-link.ts";
import { ShipCommandRefused } from "../../src/workflow/ship/command.ts";
import { StorageUnanswered } from "../../src/workflow/ship/logic.ts";
import { registerShip } from "../../src/workflow/ship/office.ts";
import { BootIdSchema } from "../../src/workflow/ship/run.ts";
import {
  ReviewStep,
  ShipState,
  isActive,
  isPaused,
  started,
  toStored,
} from "../../src/workflow/ship/state.ts";
import { repo } from "../harness.ts";
import {
  expectFailure,
  expectInterrupt,
  hold,
  protocolContext,
  protocolTrace,
  runProtocol,
} from "../machine-protocol.ts";
import type { ReplyResult } from "../machine-protocol.ts";

const id = ShipIdSchema.make("6f0c2b1e-3d4a-4c5b-9e8f-7a6b5c4d3e2f");
const decode = Schema.decodeUnknownSync(ShipState);

const snapshotShip = Schema.decodeUnknownSync(
  Schema.toType(Schema.Struct({ context: Schema.Struct({ ship: ShipState }) }))
);

const isTimeout = Schema.is(AskTimedOut);
const isStopped = Schema.is(WriterStopped);
const isRefused = Schema.is(ShipCommandRefused);
const isStorageUnanswered = Schema.is(StorageUnanswered);

const cuts = [
  "success",
  "timeout",
  "storage timeout",
  "caller interrupt",
  "stop before",
  "stop during",
  "stop after",
  "stop with accepted reply",
] as const;

for (const cut of cuts) {
  test(`Ship protocol: ${cut}`, { timeout: 5000 }, (t) =>
    runProtocol(
      t,
      Effect.gen(function* shipScenario() {
        const directory = repo();

        const location = yield* Schema.decodeEffect(Location.Ref)({
          directory,
        });

        const sessionID = Session.ID.make("ses_protocol-ship");
        const key = `ship:${sessionID}`;
        const trace = protocolTrace();
        const gate = yield* hold;
        const forget = yield* hold;
        const values = new Map<string, Schema.Json>();

        const host = Host.of(
          // SAFETY: the `pause` command and its restore read only these Host operations.
          Object.assign(Object.create(null) as Host["Service"], {
            location,
            session: {
              context: () => Effect.succeed([]),
              get: () =>
                (cut === "stop before" ? gate.wait : Effect.void).pipe(
                  Effect.as({ agent: "build", location, time: {} })
                ),
              hook: () => Effect.void,
              wait: () => Effect.void,
            },
            storage: {
              get: (name: string) =>
                Effect.sync(() => structuredClone(values.get(name))),
              scan: () => Effect.succeed({ entries: [] }),
              set: (name: string, value: Schema.Json) =>
                Effect.gen(function* set() {
                  assert.equal(name, key);
                  yield* trace.store("entered");

                  if (cut !== "stop after") {
                    yield* gate.wait;
                  }

                  values.set(name, structuredClone(value));
                  yield* trace.store("applied");

                  if (cut === "stop after") {
                    yield* gate.wait;
                  }

                  yield* trace.store("returned");
                }),
            },
          })
        );

        const build = () => {
          if (cut === "stop with accepted reply") {
            return protocolContext(host, trace, {
              beforeForget: () => forget.wait,
            });
          }

          // Ship's separate storage wait is ten seconds; the caller's deadline expires first.
          return protocolContext(
            host,
            trace,
            cut === "timeout" ? { defaultDeadline: "5 seconds" } : {}
          );
        };

        const withShip = (context: Effect.Success<ReturnType<typeof build>>) =>
          registerShip().pipe(
            Effect.provide(
              bureauLayer.pipe(
                Layer.provideMerge(Layer.succeedContext(context))
              )
            )
          );

        const context = yield* build();
        const { pid } = Context.get(context, ProcessIdentity);
        values.set(
          key,
          toStored(
            started({
              boot: BootIdSchema.make("prior-boot"),
              id,
              location: locationKey(location),
              pid,
              request: "",
              startedAt: EpochMillis.make(0),
              step: ReviewStep.make({}),
            })
          )
        );

        yield* Effect.gen(function* pauseAndCut() {
          const ship = yield* withShip(context);

          const pause = ship.command.execute({
            delivery: "queue",
            prompt: { text: "pause" },
            sessionID,
          });

          const caller = yield* pause.pipe(Effect.forkChild);
          const opened = yield* trace.until((event) => event.kind === "open");
          const owner = yield* trace.until((event) => event.kind === "hydrate");
          yield* gate.entered;
          assert.equal(
            isPaused(decode(values.get(key))),
            cut === "stop after",
            "physical application is independent of storage returning"
          );
          assert.ok(
            isActive(snapshotShip(owner.actor.getSnapshot()).context.ship),
            "Ship exposes the prior snapshot until storage returns"
          );
          assert.ok(
            !trace.events.some((event) => event.kind === "attempt"),
            "Ship cannot attempt an answer while storage is held"
          );

          const closing = cut.startsWith("stop")
            ? yield* Scope.close(owner.scope, Exit.void).pipe(Effect.forkChild)
            : undefined;

          let joinLateWrite: Fiber.Fiber<void> | undefined;

          if (cut === "stop with accepted reply") {
            // The stop won the Office wait. Hold its forget finalizer so the channel can still accept.
            yield* forget.entered;
          } else if (cut === "stop before") {
            assert.ok(closing);
            yield* Fiber.join(closing);

            const hearing = yield* Fiber.await(caller).pipe(
              Effect.timeoutOption(1),
              Effect.forkChild
            );

            yield* TestClock.adjust(1);
            const heard = yield* Fiber.join(hearing);
            assert.ok(
              Option.isSome(heard),
              "Office settles a stopped writer that attempted no reply"
            );
            expectFailure(heard.value, isStopped);
          } else if (closing) {
            expectFailure(yield* Fiber.await(caller), isStopped);
          } else if (cut === "timeout") {
            yield* TestClock.adjust("5 seconds");
            expectFailure(yield* Fiber.await(caller), isTimeout);
          } else if (cut === "storage timeout") {
            yield* TestClock.adjust("10 seconds");
            expectFailure(yield* Fiber.await(caller), isStorageUnanswered);
            assert.ok(
              isActive(snapshotShip(owner.actor.getSnapshot()).context.ship),
              "Ship cannot adopt a write whose storage wait failed"
            );
            assert.ok(isActive(decode(values.get(key))));
            joinLateWrite = yield* Scope.close(owner.scope, Exit.void).pipe(
              Effect.forkChild
            );
            yield* TestClock.adjust(1);
            assert.equal(
              joinLateWrite.pollUnsafe(),
              undefined,
              "writer Scope joins detached storage before closing"
            );
          } else if (cut === "caller interrupt") {
            yield* Fiber.interrupt(caller);
            expectInterrupt(yield* Fiber.await(caller));
          }

          if (cut !== "stop before") {
            yield* gate.letGo;
          }

          if (closing) {
            yield* Fiber.join(closing);
          }

          if (joinLateWrite) {
            yield* Fiber.join(joinLateWrite);
          }

          yield* forget.letGo;
          const result = yield* Fiber.await(caller);

          if (closing) {
            expectFailure(result, isStopped);
            assert.equal(owner.actor.getSnapshot().status, "stopped");
            assert.ok(
              isActive(snapshotShip(owner.actor.getSnapshot()).context.ship)
            );
          }

          const replies = () =>
            trace.events.filter(
              (event) =>
                (event.kind === "attempt" || event.kind === "result") &&
                event.id === opened.id &&
                event.channel === opened.channel
            );

          if (cut === "stop before") {
            assert.deepEqual(replies(), []);
            assert.ok(isActive(decode(values.get(key))));

            return;
          }

          if (!closing) {
            yield* trace.until(
              (event): event is ReplyResult =>
                event.kind === "result" &&
                event.id === opened.id &&
                event.channel === opened.channel
            );
          }

          if (cut === "storage timeout") {
            yield* trace.until(
              (
                event
              ): event is Extract<
                (typeof trace.events)[number],
                { kind: "store" }
              > => event.kind === "store" && event.point === "returned"
            );
          }

          assert.deepEqual(
            replies().map((event) =>
              event.kind === "result" ? event.accepted : event.kind
            ),
            [
              "attempt",
              cut === "success" ||
                cut === "stop with accepted reply" ||
                cut === "storage timeout",
            ]
          );

          const stores = trace.events.flatMap((event) => {
            if (event.kind === "store") {
              return [event.point];
            }

            return event.kind === "attempt" ? ["reply"] : [];
          });

          assert.deepEqual(
            stores,
            cut === "storage timeout"
              ? ["entered", "reply", "applied", "returned"]
              : ["entered", "applied", "returned", "reply"]
          );
          assert.ok(isPaused(decode(values.get(key))));

          if (cut === "success") {
            assert.deepEqual(result, Exit.succeed(true));
            assert.ok(
              isPaused(snapshotShip(owner.actor.getSnapshot()).context.ship)
            );
          }

          if (cut === "stop after") {
            // A distinct activation has no stopped snapshot to restore, only the retained host bytes.
            const successor = yield* withShip(yield* build());

            const seen = yield* successor.command
              .execute({
                delivery: "queue",
                prompt: { text: "pause" },
                sessionID,
              })
              .pipe(Effect.exit);

            assert.match(
              expectFailure(seen, isRefused).message,
              /No active Directorate ship/u
            );
            assert.equal(
              trace.events.filter((event) => event.kind === "store").length,
              3
            );
          }
        }).pipe(Effect.ensuring(gate.letGo), Effect.ensuring(forget.letGo));
      })
    )
  );
}
