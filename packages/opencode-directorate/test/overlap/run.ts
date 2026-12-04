import { test } from "bun:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";

import { SessionEvent } from "@opencode/schema/session-event";
import { Effect, Exit, Fiber, Predicate, Schema, Scope } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import type * as MailroomCopy from "../../src/platform/mailroom.ts";
import type { Harness } from "../harness.ts";
import { claimsOf, queuedPermit, sharedYield, until } from "./coordination.ts";
import { loadCopies } from "./copies.ts";
import { heldLease, holdVacate } from "./lease.ts";
import {
  assertInstalled,
  assertUninstalled,
  checkInstallations,
  slotDescriptor,
  slotField,
  slotMap,
} from "./slots.ts";

const rawArgs: readonly string[] =
  process.env.DIRECTORATE_OVERLAP_ARGS === undefined
    ? process.argv.slice(2)
    : Schema.decodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))(
        process.env.DIRECTORATE_OVERLAP_ARGS
      );

const [candidate, reference, order] = rawArgs;

assert.ok(candidate && reference, "worker requires two plugin entry URLs");

assert.ok(order === "reference first" || order === "candidate first");

assertUninstalled();

const [a, b, checkInspection] = await loadCopies(
  new URL(candidate),
  new URL(reference),
  order === "reference first",
  async (first) => {
    const mailroom: typeof MailroomCopy = await import(
      new URL("platform/mailroom.ts", first).href
    );

    mailroom.inspection();
    assertInstalled("inspect@1");
    const installed = slotDescriptor("inspect@1");

    return () => {
      const current = slotDescriptor("inspect@1");
      assert.equal(
        current?.value,
        installed?.value,
        "inspect@1 reuses the first copy's object"
      );
      assertInstalled("inspect@1");
    };
  }
);

checkInspection();

const {
  harness,
  present,
  repo,
  sealOf,
  secondsToSettle,
  settled,
  state,
  testWorld,
} = await import("../harness.ts");

const { expectWarnings, runPromise, testSignal } = await import("../logs.ts");
const { sealJson, shipState } = await import("../plugin-support.ts");

const close = (h: Harness) => h.built.run(Scope.close(h.scope, Exit.void));
const probes = () => slotMap("inspect@1", "settled");

test("live cross-copy reload", { timeout: 20_000 }, () => {
  const signal = testSignal();

  return runPromise(
    Effect.gen(function* overlap() {
      yield* TestClock.setTime(Date.now());
      const context = yield* Effect.context<never>();
      const run = Effect.runPromiseWith(context);
      const adjust = (time: Duration.Input) => run(TestClock.adjust(time));

      yield* Effect.promise(async () => {
        const dir = repo();
        const vacate = holdVacate(state);

        const start = (
          activate: typeof a.activate,
          root = dir,
          ids = "overlap"
        ) =>
          harness(root, ids, run, undefined, undefined, vacate.layer, activate);

        const releaseWrite = Promise.withResolvers<true>();
        const writing = Promise.withResolvers<true>();
        const left = await claimsOf(a);
        const openingClaims = claimsOf(b);

        await assert.doesNotReject(
          openingClaims,
          "the second copy opens the installed claims layout"
        );

        const right = await openingClaims;

        await queuedPermit(a, b);
        await sharedYield(
          left,
          right,
          a.claims.claimKey("binding", "overlap yield")
        );

        let unsubscribe: (() => void) | undefined;

        try {
          const old = await start(a.activate);
          await settled(undefined, signal);

          const lease = heldLease(state, vacate);
          const [location] = slotMap("taps@1", "locations").keys();
          assert.ok(Predicate.isString(location), "old Location taps");

          const { content } = await old.call("directorate_seal", {
            target: { kind: "local" },
          });

          const seal = sealOf(content);
          const review = a.claims.claimKey("review", seal);
          await old.launch(
            "owed-launch",
            "directorate_auditor",
            "seal: x\nquestion: q",
            "auditor",
            "running"
          );
          await present(old.hooks["tool.execute.before"])({
            agent: "directorate_liaison",
            id: "return-after-reload",
            input: {
              agent: "directorate_auditor",
              description: "late",
              prompt: "q",
            },
            sessionID: old.S("lead"),
            tool: "subagent",
          });
          assert.equal(slotMap("owed@1", "launches").get("owed-launch"), seal);
          assert.equal(
            slotMap("owed@1", "launches").get("return-after-reload"),
            seal
          );

          const child = () =>
            present(
              sealJson(seal).children.find(
                (dispatch) => dispatch.call === "owed-launch"
              )
            );

          assert.equal(child().status, "running");

          const auditor = old.S("auditor");

          const owed = await run(
            Schema.decodeEffect(SessionEvent.Execution.Succeeded)({
              created: Date.now(),
              data: { sessionID: auditor },
              durable: { aggregateID: auditor, seq: 1, version: 1 },
              id: "evt_owed",
              type: "session.execution.succeeded",
            })
          );

          const owedShip = a.claims.claimKey("ship", "owed-state");
          await run(left.leave(owedShip, "the retiring writer's text"));
          await run(left.oweReconcile(owedShip));

          const shipSession = old.S("ship");
          const ship = a.claims.claimKey("ship", shipSession);
          const storageKey = `ship:${shipSession}`;
          await old.createSession("ship", "build");
          await old.ship("", "ship");
          await old.deliver("ship");
          const owner = await run(left.holderOf(ship));
          assert.ok(owner, "old activation has a live Ship writer");
          const initial = shipState(shipSession);
          let oldWrites = 0;
          old.beforeSet(async (key) => {
            if (key === storageKey) {
              oldWrites += 1;
              writing.resolve(true);
              await releaseWrite.promise;
            }
          });
          old.projectOutcome("failed", "ship");

          const failure = {
            data: {
              error: { message: "the held turn failed" },
              sessionID: shipSession,
            },
            id: "event-held-write",
            type: "session.execution.failed",
          };

          const emitted = old.bus.emit(failure);

          await writing.promise;
          expectWarnings(
            /could not settle ship session execution[\s\S]*StorageUnanswered/u,
            /closing the mailroom took longer than 30 seconds/u
          );
          assert.equal(
            await secondsToSettle(emitted, adjust, 11),
            10,
            "the tap stopped waiting at the storage deadline"
          );
          assert.deepEqual(
            shipState(shipSession),
            initial,
            "no write landed yet"
          );
          // Replay on B has to carry the payload; the fake host never projected this outcome.
          await run(a.oweEvent(location, owed));
          const foreign = await start(b.activate, repo(), "other location");
          await foreign.bus.emit({
            data: { sessionID: foreign.S("untouched") },
            type: "session.idle",
          });
          assert.equal(
            child().status,
            "running",
            "another Location did not take the owed event"
          );
          await close(foreign);
          lease.stillHeld();

          const bulletin: string[] = [];
          unsubscribe = await run(
            right.subscribe(review, () => bulletin.push("notified"))
          );
          await run(left.announce(review));
          assert.deepEqual(
            bulletin,
            ["notified"],
            "the second copy heard the first copy's announcement"
          );
          unsubscribe();
          await run(left.announce(review));
          assert.deepEqual(
            bulletin,
            ["notified"],
            "unsubscribe is local to the subscription"
          );
          const unchangedInstallations = checkInstallations();

          const updates: string[] = [];
          unsubscribe = await run(
            left.subscribe(review, () => {
              updates.push(child().status);
            })
          );

          const successor = await start(b.activate);
          const taps = slotMap("taps@1", "locations");
          await until(
            () => {
              const owners = taps.get(location);

              return Array.isArray(owners) && owners.length === 2;
            },
            "both copies subscribed to the same Location",
            signal
          );
          assert.equal(probes().size, 2, "inspection sees both active probes");
          checkInspection();

          const successorEpoch = [...probes().keys()].find(
            (epoch) => epoch !== owner.epoch
          );

          assert.ok(successorEpoch && probes().has(owner.epoch));
          const successorProbe = probes().get(successorEpoch);
          assert.ok(Predicate.isFunction(successorProbe));

          const sharedOwner = await run(right.holderOf(ship));
          assert.equal(
            sharedOwner?.holder,
            owner.holder,
            "both copies see one live Ship writer"
          );
          lease.stillHeld();

          const event = {
            data: { sessionID: old.S("untouched") },
            id: "event-tap-precedence",
            type: "session.idle",
          };

          await old.bus.emit(event);
          const heard = slotField("heard@1", "ids");
          assert.ok(heard instanceof Set);
          assert.equal(
            heard.has(event.id),
            false,
            "the older tap did not hear the event"
          );
          await successor.bus.emit(event);
          assert.equal(
            heard.has(event.id),
            true,
            "the replacement tap heard it"
          );
          assert.equal(
            child().status,
            "completed",
            "the new tap applied the owed event absent from host history"
          );
          await until(
            () => updates.includes("completed"),
            "the replay commit woke the other copy's bulletin subscription",
            signal
          );
          unsubscribe();
          assert.deepEqual(
            await run(b.takeOwed(location)),
            [],
            "the successor consumed the owed event"
          );
          assert.equal(
            await run(right.takeLeft(owedShip)),
            "the retiring writer's text",
            "the second copy received the retiring writer's text"
          );
          assert.equal(
            await run(right.takeReconcile(owedShip)),
            true,
            "the second copy took the reconcile mark"
          );
          assert.equal(await run(left.takeLeft(owedShip)), undefined);
          assert.equal(await run(left.takeReconcile(owedShip)), false);
          assert.equal(
            await run(right.takeLaunchHint("owed-launch")),
            seal,
            "the returning copy found the launch's original seal"
          );
          assert.equal(
            await run(left.takeLaunchHint("owed-launch")),
            undefined,
            "the launch hint is one-shot across versions"
          );
          unchangedInstallations();

          const peer = await start(a.activate, repo(), "peer location");
          const sessionID = peer.S("dedupe");

          const duplicate = {
            data: { sessionID },
            id: "event-heard-across-locations",
            type: "session.deleted",
          };

          const sealId = present(await run(left.sealHint(old.S("lead"))));
          await run(left.hintSeal(sessionID, sealId));
          await successor.bus.emit(duplicate);
          assert.equal(
            await run(left.sealHint(sessionID)),
            undefined,
            "first tap applied the deletion"
          );
          await run(left.hintSeal(sessionID, sealId));
          await peer.bus.emit(duplicate);
          assert.equal(
            await run(right.sealHint(sessionID)),
            seal,
            "the other Location suppressed the same event ID"
          );
          await run(left.dropSealHint(sessionID, sealId));
          await close(peer);

          const closing = close(old);
          assert.equal(
            await secondsToSettle(closing, adjust, 31),
            30,
            "old scope hit the close cap"
          );
          await closing;
          const closingOwner = await run(right.holderOf(ship));
          assert.equal(
            closingOwner?.holder,
            owner.holder,
            "old claim survives the close cap and the pending write"
          );
          lease.stillHeld();

          const adoptedFrom: { epoch: unknown; record: unknown }[] = [];
          successor.beforeStorageGet((key) => {
            if (key === storageKey) {
              adoptedFrom.push({
                epoch: slotMap("claims@1", "epochs").get(ship),
                record: testWorld().storage.get(key),
              });
            }

            return Promise.resolve();
          });
          const takeover = Promise.allSettled([successor.ship("stop", "ship")]);
          await until(
            () => slotMap("claims@1", "yielding").has(ship),
            "successor asked the live writer to yield",
            signal
          );
          await run(
            Effect.gen(function* waitAcrossCopies() {
              const cancelled = yield* Effect.forkChild(right.yield(ship), {
                startImmediately: true,
              });

              const waiting = yield* Effect.forkChild(right.yield(ship), {
                startImmediately: true,
              });

              yield* Fiber.interrupt(cancelled);
              assert.equal(
                yield* right
                  .holderOf(ship)
                  .pipe(Effect.map((claim) => claim?.holder)),
                owner.holder
              );
              assert.equal(
                adoptedFrom.length,
                0,
                "successor did not hydrate before the write landed"
              );
              releaseWrite.resolve(true);
              yield* Fiber.join(waiting);
            })
          );

          const [stopped] = await takeover;
          assert.equal(
            stopped?.status,
            "fulfilled",
            "successor stopped the Ship"
          );

          const [firstRead] = adoptedFrom;
          assert.ok(firstRead, "successor hydrated after the pending write");
          assert.equal(
            firstRead.epoch,
            successorEpoch,
            "only the successor held the Ship claim at hydration"
          );
          assert.deepEqual(
            firstRead.record,
            {
              ...initial,
              reason: "The session failed: the held turn failed",
              status: "paused",
            },
            "the successor hydrated from the landed write"
          );
          assert.equal(
            oldWrites,
            1,
            "the incumbent made exactly one pending write"
          );
          assert.equal(
            testWorld().storage.has(storageKey),
            false,
            "successor stopped the landed Ship"
          );
          await until(
            () => !probes().has(owner.epoch),
            "old close left only the successor's inspection probe",
            signal
          );
          assert.deepEqual([...probes().keys()], [successorEpoch]);
          assert.equal(
            probes().get(successorEpoch),
            successorProbe,
            "old close preserves the successor's probe"
          );
          checkInspection();
          const newOwner = await run(right.holderOf(ship));
          assert.notEqual(
            newOwner?.holder,
            owner.holder,
            "old Ship claim was released"
          );
          const remainingTaps = taps.get(location);
          assert.deepEqual(
            remainingTaps,
            [successorEpoch],
            "old close left the successor's tap"
          );
          lease.stillHeld();
          unchangedInstallations();

          // The current session no longer names the origin: only the real before-hook's hint identifies the late child.
          await assert.rejects(
            successor.call("directorate_report", { seal }),
            /Protocol hold \(Coverage\)/u
          );
          await assert.rejects(
            successor.call("directorate_report", { seal }),
            /Protocol hold \(Active Personnel\)/u
          );
          await successor.call("directorate_report", { seal });
          assert.ok(sealJson(seal).reportedAt);

          const replacement = await successor.call("directorate_seal", {
            target: { kind: "local" },
          });

          // A copy already hosting the filed review can restore the origin from its actor; receive without adopting it.
          const returning = await start(b.activate, repo());
          const late = successor.S("late-return");
          await present(returning.hooks["tool.execute.after"])({
            id: "return-after-reload",
            result: { metadata: { sessionID: late, status: "running" } },
            sessionID: successor.S("lead"),
            status: "completed",
            tool: "subagent",
          });
          assert.deepEqual(
            returning.interrupted,
            [late],
            "the other copy stopped the child belonging to the filed review"
          );
          assert.deepEqual(sealJson(sealOf(replacement.content)).children, []);
          assert.equal(
            slotMap("owed@1", "launches").has("return-after-reload"),
            false
          );
          await close(returning);

          vacate.arm();
          await lease.vacate(close(successor));
          assert.equal(probes().size, 0, "last close removed the final probe");
        } finally {
          unsubscribe?.();
          releaseWrite.resolve(true);
          vacate.release();
          await turn();
        }
      });
    }).pipe(Effect.provide(TestClock.layer()))
  );
});
