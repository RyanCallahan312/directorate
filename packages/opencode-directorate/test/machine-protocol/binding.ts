import { test } from "bun:test";
import assert from "node:assert/strict";

import { Location } from "@opencode/schema/location";
import { fromPartial } from "@total-typescript/shoehorn";
import { Context, Effect, Exit, Fiber, Layer, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";

import { Actor, Liaison } from "../../src/agents/agent.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { Host } from "../../src/platform/host.ts";
import { AskTimedOut, WriterStopped } from "../../src/platform/mailroom.ts";
import {
  RecordCommit,
  RecordCreation,
  Records,
} from "../../src/records/records.ts";
import { registerReport } from "../../src/report/filing.ts";
import { bindings } from "../../src/review/binding.ts";
import { coldReviewLayer } from "../cold-prep.ts";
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

const session = SessionIdSchema.make("ses_protocol-binding");
const liaison = Actor.make({ agent: Liaison.id, session });

for (const cut of [
  "success",
  "timeout",
  "caller interrupt",
  "stop after publication",
] as const) {
  test(`Binding protocol: ${cut}`, { timeout: 5000 }, async () => {
    await runProtocol(
      Effect.gen(function* bindingScenario() {
        const directory = repo();

        const location = yield* Schema.decodeEffect(Location.Ref)({
          directory,
        });

        const trace = protocolTrace();
        const gate = yield* hold;
        const captures: Parameters<Records["Service"]["load"]>[0][] = [];
        let marker: string | undefined;

        const host = Host.of(
          // SAFETY: this capture uses only the Location and these session operations.
          fromPartial<Host["Service"]>({
            location,
            session: {
              get: () =>
                Effect.succeed({
                  agent: Liaison.id,
                  id: session,
                  location,
                  time: {},
                }),
              instructions: {
                entry: {
                  list: () => Effect.succeed([]),
                  put: ({ value }: { value: string }) =>
                    (cut === "stop after publication"
                      ? gate.wait
                      : Effect.void
                    ).pipe(
                      Effect.andThen(
                        Effect.sync(() => {
                          marker = value;
                        })
                      ),
                      Effect.andThen(trace.store("marker set"))
                    ),
                },
              },
            },
          })
        );

        const context = yield* protocolContext(
          host,
          trace,
          cut === "timeout" ? { defaultDeadline: "5 seconds" } : {}
        );

        const raw = Context.get(context, Records);
        const { create } = Context.get(context, RecordCreation);

        const recording = recordCommit(
          Context.get(context, RecordCommit),
          trace
        );

        const creation = RecordCreation.of({
          create: (id, body) =>
            create(
              id,
              Effect.sync(() => captures.push(id)).pipe(
                Effect.andThen(
                  cut === "timeout" || cut === "caller interrupt"
                    ? gate.wait
                    : Effect.void
                ),
                Effect.andThen(body)
              )
            ),
        });

        const bureau = coldReviewLayer.pipe(
          Layer.provideMerge(
            Layer.succeedContext(
              context.pipe(
                Context.add(RecordCommit, recording),
                Context.add(RecordCreation, creation)
              )
            )
          )
        );

        const binding = yield* Effect.gen(function* registerBinding() {
          const { abandon } = yield* registerReport();

          return yield* bindings(abandon);
        }).pipe(Effect.provide(bureau));

        yield* Effect.gen(function* captureAndCut() {
          const caller = yield* binding
            .start(liaison, { target: { kind: "local" } })
            .pipe(Effect.forkChild);

          const opened = yield* trace.until((event) => event.kind === "open");

          const owner = yield* trace.until((event) => event.kind === "hydrate");

          const reply = trace.until(
            (event): event is ReplyResult =>
              event.kind === "result" && event.id === opened.id
          );

          if (cut !== "success") {
            yield* gate.entered;
          }

          if (cut === "timeout" || cut === "caller interrupt") {
            if (cut === "timeout") {
              yield* TestClock.adjust("5 seconds");
              expectFailure(yield* Fiber.await(caller), Schema.is(AskTimedOut));
            } else {
              yield* Fiber.interrupt(caller);
              expectInterrupt(yield* Fiber.await(caller));
            }

            yield* gate.letGo;
            assert.equal((yield* reply).accepted, false);
          } else if (cut === "stop after publication") {
            const [id] = captures;
            assert.ok(id);
            assert.equal((yield* raw.load(id)).ownerSession, session);
            assert.equal(marker, undefined);

            const closing = yield* Scope.close(owner.scope, Exit.void).pipe(
              Effect.forkChild
            );

            expectFailure(yield* Fiber.await(caller), Schema.is(WriterStopped));
            yield* gate.letGo;
            yield* Fiber.join(closing);
            const stopped: unknown = owner.actor.getSnapshot();
            assert.ok(
              Schema.is(Schema.Struct({ status: Schema.String }))(stopped)
            );
            assert.equal(stopped.status, "stopped");
          } else {
            assert.match(yield* Fiber.join(caller), /containment/iu);
            assert.ok((yield* reply).accepted);
          }

          const [id] = captures;
          assert.ok(id);
          assert.deepEqual(captures, [id]);

          const committed =
            cut === "success" || cut === "stop after publication";

          const stored = yield* raw.find(id);
          assert.equal(stored?.ownerSession, committed ? session : undefined);

          const attempts = trace.events.filter(
            (event) => event.kind === "attempt" && event.id === opened.id
          );

          assert.equal(
            attempts.length,
            cut === "stop after publication" ? 0 : 1
          );

          const stores = trace.events.flatMap((event) =>
            event.kind === "store" ? [event.point] : []
          );

          assert.deepEqual(
            stores,
            committed ? ["commit entered", "commit returned", "marker set"] : []
          );

          if (committed) {
            assert.ok(marker?.includes(id) === true);
          }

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
        }).pipe(Effect.ensuring(gate.letGo));
      })
    );
  });
}
