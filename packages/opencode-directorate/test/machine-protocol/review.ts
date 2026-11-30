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
  Option,
  Schema,
  Scope,
} from "effect";
import { badArgument } from "effect/PlatformError";
import { TestClock } from "effect/testing";

import { Actor, Liaison } from "../../src/feature/agents/agent.ts";
import { LedgerJson, Note } from "../../src/feature/ledger/entry.ts";
import { Host } from "../../src/platform/host.ts";
import {
  AskTimedOut,
  Mailroom,
  WriterStopped,
} from "../../src/platform/mailroom.ts";
import {
  ActiveSeal,
  Records,
  SealUnavailable,
} from "../../src/records/records.ts";
import { Seal, SealJson } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { BackgroundWrite, Sessions } from "../../src/seal/seal.ts";
import { ReviewBureau, bureauLayer } from "../../src/workflow/review/bureau.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { repo } from "../harness.ts";
import { expectWarnings } from "../logs.ts";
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

const snapshotSeal = Schema.decodeUnknownSync(
  Schema.toType(Schema.Struct({ context: Schema.Struct({ seal: Seal }) }))
);

const isTimeout = Schema.is(AskTimedOut);
const isStopped = Schema.is(WriterStopped);
const decodeSeal = Schema.decodeUnknownSync(SealJson);
const decodeLedger = Schema.decodeUnknownSync(LedgerJson);

const cuts = [
  "success",
  "timeout",
  "caller interrupt",
  "cancel before",
  "stop before",
  "stop during",
  "stop after",
  "replacement failure",
  "activation fence",
] as const;

for (const [index, cut] of cuts.entries()) {
  test(`Review protocol: ${cut}`, { timeout: 5000 }, (t) =>
    runProtocol(
      t,
      Effect.gen(function* reviewScenario() {
        const directory = repo();

        const location = yield* Schema.decodeEffect(Location.Ref)({
          directory,
        });

        const host = Host.of(
          // SAFETY: the unarmed Bureau for a seeded review only uses the Location and marker lookup.
          Object.assign(Object.create(null) as Host["Service"], {
            location,
            session: {
              instructions: { entry: { list: () => Effect.succeed([]) } },
            },
          })
        );

        const trace = protocolTrace();
        const gate = yield* hold;

        const context = yield* protocolContext(
          host,
          trace,
          cut === "timeout" ? { defaultDeadline: "5 seconds" } : {}
        );

        const initial = bareSeal({
          host: directory,
          id: SealIdSchema.make(`directorate-20260101000000-abcd0${index}`),
          repo: directory,
        });

        assert.ok(initial.ownerSession);

        const ledger = emptyLedger.noted(
          Note.make({
            at: initial.createdAt,
            by: Actor.make({
              agent: Liaison.id,
              session: initial.ownerSession,
            }),
            kind: "limit",
            text: "second half of the pair",
          })
        );

        const next = Seal.make({ ...initial, description: "published" });
        const native = Context.get(context, FileSystem.FileSystem);
        const raw = Context.get(context, Records);
        const dir = path.join(raw.root, initial.id);
        const destination = path.join(dir, "seal.json");

        const fault = badArgument({
          description: "injected before review seal replacement",
          method: "rename",
          module: "FileSystem",
        });

        const fs = FileSystem.FileSystem.of({
          ...native,
          rename: (from, to) =>
            to === destination
              ? Effect.gen(function* replaceSeal() {
                  yield* trace.store("seal replacement entered");

                  if (cut === "replacement failure") {
                    return yield* fault;
                  }

                  if (cut !== "stop after" && cut !== "stop before") {
                    yield* gate.wait;
                  }

                  yield* native.rename(from, to);
                  yield* trace.store("seal replacement applied");

                  if (cut === "stop after") {
                    yield* gate.wait;
                  }
                })
              : native.rename(from, to),
        });

        const injected = yield* Layer.build(Layer.fresh(Records.layer)).pipe(
          Effect.provideContext(Context.add(context, FileSystem.FileSystem, fs))
        );

        const bureauContext = Context.add(
          Context.merge(context, injected),
          Records,
          recordCommit(Context.get(injected, Records), trace)
        );

        const bureau = (ports: typeof context) =>
          Layer.build(
            bureauLayer.pipe(Layer.provide(Layer.succeedContext(ports)))
          );

        const services = yield* bureau(bureauContext);
        const review = Context.get(services, ReviewBureau);
        const sessions = Context.get(services, Sessions);
        yield* raw.create(initial.id, raw.saveBoth(initial, emptyLedger));
        yield* review.adopt(initial.id);
        const owner = yield* trace.until((event) => event.kind === "hydrate");

        const write = sessions.mutate(
          initial.id,
          BackgroundWrite.make({}),
          () =>
            (cut === "stop before" || cut === "cancel before"
              ? gate.wait
              : Effect.void
            ).pipe(Effect.as({ ledger, out: "published", seal: next }))
        );

        if (cut === "replacement failure") {
          expectWarnings(
            /finishing the pair commit[\s\S]*injected before review seal replacement/u
          );
        }

        yield* Effect.gen(function* writeAndCut() {
          const caller = yield* write.pipe(Effect.forkChild);
          const opened = yield* trace.until((event) => event.kind === "open");

          if (cut !== "replacement failure") {
            assert.equal(
              yield* Effect.raceFirst(
                gate.entered.pipe(Effect.as("held")),
                Fiber.await(caller).pipe(Effect.as("caller"))
              ),
              "held",
              "caller answered before entering the selected cut"
            );

            yield* Effect.gen(function* checkHeldPair() {
              const physical = decodeSeal(
                yield* native.readFileString(destination)
              );

              assert.equal(
                physical.description,
                cut === "stop after" ? next.description : initial.description
              );
              const read = yield* raw.open(initial.id);

              const beforeCommit =
                cut === "stop before" || cut === "cancel before";

              assert.equal(
                read.seal.description,
                beforeCommit ? initial.description : next.description
              );
              assert.equal(read.ledger.notes.length, beforeCommit ? 0 : 1);
              assert.equal(
                snapshotSeal(owner.actor.getSnapshot()).context.seal
                  .description,
                initial.description,
                "Review exposes the prior committed snapshot until the write returns"
              );
            });

            if (cut === "success") {
              const settings = yield* review.settingsLine(initial.id);
              assert.ok(
                Option.isSome(settings) && settings.value === undefined,
                "the registered Review line action served empty settings"
              );

              const line = yield* trace.until(
                (event): event is ReplyResult =>
                  event.kind === "result" && event.id.includes(":settings:")
              );

              assert.ok(
                line.accepted,
                "the registered settings-line action answered during the held write"
              );
              assert.ok(
                !trace.events.some(
                  (event) => event.kind === "attempt" && event.id === opened.id
                )
              );
            }
          }

          const draining = yield* Effect.gen(function* draining() {
            if (cut !== "activation fence") {
              return;
            }

            const activation = Context.get(context, Mailroom);
            yield* activation.fence;
            yield* activation.resume;
            assert.equal(
              yield* activation.opened,
              false,
              "RESUME cannot reopen a fence"
            );
            const drained = yield* activation.drained.pipe(Effect.forkChild);
            yield* TestClock.adjust(1);
            assert.equal(
              drained.pollUnsafe(),
              undefined,
              "a fenced activation cannot finish draining a held writer"
            );
            assert.equal(yield* activation.taking, false);

            return drained;
          });

          const closing = cut.startsWith("stop")
            ? yield* Scope.close(owner.scope, Exit.void).pipe(Effect.forkChild)
            : undefined;

          if (closing) {
            expectFailure(yield* Fiber.await(caller), isStopped);
          } else if (cut === "timeout") {
            yield* TestClock.adjust("5 seconds");
            expectFailure(yield* Fiber.await(caller), isTimeout);
          } else if (cut === "caller interrupt" || cut === "cancel before") {
            yield* Fiber.interrupt(caller);
            expectInterrupt(yield* Fiber.await(caller));
          }

          if (cut !== "cancel before") {
            yield* gate.letGo;
          }

          if (closing) {
            yield* Fiber.join(closing);
            assert.equal(owner.actor.getSnapshot().status, "stopped");
            assert.equal(
              snapshotSeal(owner.actor.getSnapshot()).context.seal.description,
              initial.description
            );
          }

          if (cut === "cancel before") {
            yield* TestClock.adjust(1);

            const reply = trace.events.find(
              (event): event is ReplyResult =>
                event.kind === "result" && event.id === opened.id
            );

            assert.ok(
              reply,
              "cancel settles staged work without releasing the transition"
            );
            assert.equal(reply.accepted, false);
            assert.ok(!trace.events.some((event) => event.kind === "store"));
            assert.equal(
              (yield* raw.load(initial.id)).description,
              initial.description
            );

            return;
          }

          const isReply = (
            event: (typeof trace.events)[number]
          ): event is ReplyResult =>
            event.kind === "result" && event.id === opened.id;

          const reply = closing
            ? trace.events.find(isReply)
            : yield* trace.until(isReply);

          assert.ok(
            reply,
            "the committed Review job attempted its reply before Scope closure finished"
          );

          const accepted =
            cut === "success" ||
            cut === "replacement failure" ||
            cut === "activation fence";

          assert.equal(reply.accepted, accepted);

          if (accepted) {
            assert.deepEqual(
              yield* Fiber.await(caller),
              Exit.succeed("published")
            );
            assert.equal(
              snapshotSeal(owner.actor.getSnapshot()).context.seal.description,
              next.description
            );
          }

          assert.equal(
            trace.events.filter(
              (event) => event.kind === "attempt" && event.id === opened.id
            ).length,
            1
          );
          assert.ok(
            trace.events.findIndex(
              (event) =>
                event.kind === "store" && event.point === "commit returned"
            ) <
              trace.events.findIndex(
                (event) => event.kind === "attempt" && event.id === opened.id
              )
          );
          const committed = yield* raw.open(initial.id);
          assert.equal(committed.seal.description, next.description);
          assert.equal(committed.ledger.notes[0]?.text, ledger.notes[0]?.text);

          if (draining) {
            yield* Fiber.join(draining);
          }

          yield* Effect.gen(function* checkRecovery() {
            if (cut === "replacement failure") {
              assert.equal(
                decodeSeal(yield* native.readFileString(destination))
                  .description,
                initial.description
              );
              assert.equal(
                decodeLedger(
                  yield* native.readFileString(path.join(dir, "ledger.json"))
                ).notes.length,
                1
              );
              assert.ok(yield* native.exists(path.join(dir, "commit.json")));

              const unavailable = yield* Context.get(services, ActiveSeal)
                .quiesced(
                  initial.id,
                  Effect.die("copy cannot begin before the journal is applied")
                )
                .pipe(Effect.flip);

              assert.ok(Schema.is(SealUnavailable)(unavailable));
              assert.match(
                unavailable.message,
                /injected before review seal replacement/u
              );
              assert.ok(yield* native.exists(path.join(dir, "commit.json")));

              // The next authoritative write finishes the pending pair before the journal is removed.
              yield* raw.save(next);
              assert.ok(!(yield* native.exists(path.join(dir, "commit.json"))));
              assert.equal(
                decodeSeal(yield* native.readFileString(destination))
                  .description,
                next.description
              );
            }
          });

          if (cut === "success") {
            // External replacement changes the version. The real Pump restores it before it admits the next request.
            const external = Seal.make({
              ...next,
              description: "external replacement",
            });

            yield* raw.save(external);
            assert.equal(
              snapshotSeal(owner.actor.getSnapshot()).context.seal.description,
              next.description
            );

            const seen = yield* sessions.mutate(
              initial.id,
              BackgroundWrite.make({}),
              () =>
                Effect.sync(() => ({
                  out: snapshotSeal(owner.actor.getSnapshot()).context.seal
                    .description,
                }))
            );

            assert.equal(
              seen,
              external.description,
              "the authoritative read is adopted before the next command runs"
            );
          }
        }).pipe(Effect.ensuring(gate.letGo));
      })
    )
  );
}
