import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { Location } from "@opencode/schema/location";
import {
  Context,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Schema,
  Scope,
} from "effect";
import { TestClock } from "effect/testing";

import { Actor, Liaison } from "../../src/feature/agents/agent.ts";
import { registerReport } from "../../src/feature/report/filing.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { Host } from "../../src/platform/host.ts";
import { AskTimedOut, WriterStopped } from "../../src/platform/mailroom.ts";
import { Records } from "../../src/records/records.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { bindings } from "../../src/workflow/review/binding.ts";
import { reviewLayer } from "../../src/workflow/review/bureau.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { repo } from "../harness.ts";
import {
  expectFailure,
  expectInterrupt,
  hold,
  protocolContext,
  protocolTrace,
  recordCommit,
  runProtocol,
} from "../machine-protocol.ts";
import type { ReplyResult } from "../machine-protocol.ts";

const isStopped = Schema.is(WriterStopped);
const isTimeout = Schema.is(AskTimedOut);
const session = SessionIdSchema.make("ses_protocol-binding");
const liaison = Actor.make({ agent: Liaison.id, session });
const markerKey = "directorate-seal";

const cuts = [
  "success",
  "timeout",
  "caller interrupt",
  "stop before",
  "stop during",
  "stop after",
  "stop after publication",
] as const;

for (const [index, cut] of cuts.entries()) {
  test(`Binding protocol: ${cut}`, { timeout: 5000 }, (t) =>
    runProtocol(
      t,
      Effect.gen(function* bindingScenario() {
        const directory = repo();

        const location = yield* Schema.decodeEffect(Location.Ref)({
          directory,
        });

        const trace = protocolTrace();
        const gate = yield* hold;
        const markers = new Map<string, string>();
        let replacing = true;
        let interruptedAtIntent = false;

        const intentCut = gate.wait.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interruptedAtIntent = true;
            })
          )
        );

        const host = Host.of(
          // SAFETY: this resume and its recovery use only these session and Location operations.
          Object.assign(Object.create(null) as Host["Service"], {
            location,
            session: {
              get: ({ sessionID }: { sessionID: string }) =>
                Effect.succeed({
                  agent: Liaison.id,
                  id: sessionID,
                  location,
                  time: {},
                }),
              instructions: {
                entry: {
                  list: ({ sessionID }: { sessionID: string }) =>
                    Effect.sync(() => {
                      const value = markers.get(sessionID);

                      return value === undefined
                        ? []
                        : [{ key: markerKey, value }];
                    }),
                  put: ({
                    sessionID,
                    value,
                  }: {
                    sessionID: string;
                    value: string;
                  }) =>
                    (replacing && cut === "stop after publication"
                      ? gate.wait
                      : Effect.void
                    ).pipe(
                      Effect.andThen(
                        Effect.sync(() => markers.set(sessionID, value))
                      ),
                      Effect.andThen(trace.store("marker set"))
                    ),
                  remove: ({ sessionID }: { sessionID: string }) =>
                    Effect.sync(() => {
                      markers.delete(sessionID);
                    }),
                },
              },
            },
          })
        );

        const traceContext = () =>
          protocolContext(
            host,
            trace,
            cut === "timeout" ? { defaultDeadline: "5 seconds" } : {}
          );

        const context = yield* traceContext();
        const raw = Context.get(context, Records);
        const native = Context.get(context, FileSystem.FileSystem);
        const dir = path.join(raw.root, ".bindings");
        const intent = path.join(dir, `${encodeURIComponent(session)}.json`);

        const initial = bareSeal({
          host: directory,
          id: SealIdSchema.make(`directorate-20260101000000-cafd0${index}`),
          repo: directory,
        });

        yield* raw.create(initial.id, raw.saveBoth(initial, emptyLedger));

        const fileSystem = FileSystem.FileSystem.of({
          ...native,
          rename: (from, to) =>
            to === intent
              ? Effect.gen(function* replaceIntent() {
                  if (
                    cut === "stop during" ||
                    cut === "timeout" ||
                    cut === "caller interrupt"
                  ) {
                    yield* intentCut;
                  }

                  yield* native.rename(from, to);
                  yield* trace.store("intent replaced");

                  if (cut === "stop after") {
                    yield* intentCut;
                  }
                })
              : native.rename(from, to),
          writeFileString: (name, text, options) =>
            (cut === "stop before" && name.startsWith(`${dir}${path.sep}`)
              ? intentCut
              : Effect.void
            ).pipe(Effect.andThen(native.writeFileString(name, text, options))),
        });

        const build = (base: typeof context, files: FileSystem.FileSystem) =>
          Effect.gen(function* buildPorts() {
            const ports = base.pipe(
              Context.add(FileSystem.FileSystem, files),
              Context.add(
                Records,
                recordCommit(Context.get(base, Records), trace)
              )
            );

            const bureau = reviewLayer.pipe(
              Layer.provideMerge(Layer.succeedContext(ports))
            );

            return yield* Effect.gen(function* registerBinding() {
              const { autoReport } = yield* registerReport();

              return yield* bindings(autoReport, () =>
                Effect.die("resume cannot notify Ship")
              );
            }).pipe(Effect.provide(bureau));
          });

        yield* Effect.gen(function* resumeAndCut() {
          const binding = yield* build(context, fileSystem);

          const caller = yield* binding
            .start(liaison, { resume: initial.id })
            .pipe(Effect.forkChild);

          const opened = yield* trace.until((event) => event.kind === "open");
          const owner = yield* trace.until((event) => event.kind === "hydrate");

          if (cut !== "success") {
            assert.equal(
              yield* Effect.raceFirst(
                gate.entered.pipe(Effect.as("held")),
                Fiber.await(caller).pipe(Effect.as("caller"))
              ),
              "held"
            );
            assert.equal(
              yield* native.exists(intent),
              cut === "stop after" || cut === "stop after publication"
            );
            assert.equal(
              (yield* raw.load(initial.id)).ownerSession,
              cut === "stop after publication" ? session : initial.ownerSession
            );
          }

          if (cut.startsWith("stop")) {
            const closing = yield* Scope.close(owner.scope, Exit.void).pipe(
              Effect.forkChild
            );

            expectFailure(yield* Fiber.await(caller), isStopped);

            if (cut !== "stop after publication") {
              yield* TestClock.adjust(1);
              assert.ok(
                interruptedAtIntent,
                "Scope close interrupts the Binding intent operation"
              );
            }

            yield* Fiber.join(closing);
            assert.equal(owner.actor.getSnapshot().status, "stopped");
          } else if (cut === "timeout" || cut === "caller interrupt") {
            if (cut === "timeout") {
              yield* TestClock.adjust("5 seconds");
              expectFailure(yield* Fiber.await(caller), isTimeout);
            } else {
              yield* Fiber.interrupt(caller);
              expectInterrupt(yield* Fiber.await(caller));
            }

            yield* gate.letGo;

            const reply = yield* trace.until(
              (event): event is ReplyResult =>
                event.kind === "result" && event.id === opened.id
            );

            assert.equal(reply.accepted, false);
            assert.equal(yield* native.exists(intent), false);
          } else {
            assert.match(yield* Fiber.join(caller), /Resumed containment/u);

            const reply = yield* trace.until(
              (event): event is ReplyResult =>
                event.kind === "result" && event.id === opened.id
            );

            assert.ok(reply.accepted);
          }

          if (cut === "stop after" || cut === "stop after publication") {
            replacing = false;
            const successor = yield* build(yield* traceContext(), native);
            yield* successor.repairPendingIntents;
            assert.equal(yield* native.exists(intent), false);
          }

          const committed =
            cut === "success" || cut === "stop after publication";

          assert.equal(
            (yield* raw.load(initial.id)).ownerSession,
            committed ? session : initial.ownerSession
          );

          if (committed) {
            assert.ok(markers.get(session)?.includes(initial.id));
          } else {
            assert.equal(markers.get(session), undefined);
          }

          const attempts = trace.events.filter(
            (event) => event.kind === "attempt" && event.id === opened.id
          );

          assert.equal(attempts.length, cut.startsWith("stop") ? 0 : 1);

          const stores = trace.events.flatMap((event) =>
            event.kind === "store" ? [event.point] : []
          );

          if (committed) {
            assert.deepEqual(stores, [
              "intent replaced",
              "commit entered",
              "commit returned",
              "marker set",
            ]);

            if (cut === "success") {
              const [attempt] = attempts;
              assert.ok(attempt);
              assert.ok(
                trace.events.indexOf(attempt) >
                  trace.events.findIndex(
                    (event) =>
                      event.kind === "store" && event.point === "marker set"
                  )
              );
            }
          } else {
            assert.ok(!stores.includes("commit entered"));
          }
        }).pipe(Effect.ensuring(gate.letGo));
      })
    )
  );
}
