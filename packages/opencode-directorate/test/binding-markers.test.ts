// A session's `directorate-seal` marker has one writer in the process, the session's Binding: an old review's epilogue
// in one activation cannot erase the newer review's marker another activation wrote, and a clear the Binding is asked
// for while it is changing the session's review waits until the change is done. A bureau built without Bindings
// compares and removes the marker itself.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { Plugin } from "@opencode/plugin/effect";
import {
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Schema,
} from "effect";

import { Actor } from "../src/feature/agents/agent.ts";
import { platformLayer } from "../src/index.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import type { SessionId } from "../src/platform/host-id.ts";
import {
  bindingClaim,
  Host,
  SessionHints,
  WriterClaims,
} from "../src/platform/platform.ts";
import { Records } from "../src/records/records.ts";
import { Seal } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import type { SealId } from "../src/seal/seal-id.ts";
import { SessionMarkers } from "../src/seal/seal.ts";
import { bindings } from "../src/workflow/review/binding.ts";
import { BindingIntent } from "../src/workflow/review/binding/intent.ts";
import { bureauLayer, ReviewBureau } from "../src/workflow/review/review.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const stateDir = mkdtempSync(path.join(tmpdir(), "directorate-markers-"));

after(() => rmSync(stateDir, { force: true, recursive: true }));

const T0 = DateTime.makeUnsafe("2026-07-07T09:00:00.000Z");
const SEAL_ENTRY = "directorate-seal";

let unique = 0;

const freshId = () =>
  SealIdSchema.make(
    `directorate-20260707090000-${(unique += 1).toString(16).padStart(6, "0")}`
  );

/**
 * The host every activation in a test shares: session records, and each session's instruction entries. `holdList`
 * holds the next read of a session's entries after it has read them, until `release` completes.
 */
const sharedHost = () => {
  const entries = new Map<string, Map<string, string>>();

  let hold:
    | { entered: Deferred.Deferred<true>; release: Deferred.Deferred<true> }
    | undefined;

  // SAFETY: the bureau and the Binding touch only the session domain below in these tests.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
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
          list: ({ sessionID }: { sessionID: string }) =>
            Effect.gen(function* list() {
              const read = [...(entries.get(sessionID) ?? [])].map(
                ([key, value]) => ({ key, value })
              );

              const held = hold;

              hold = undefined;

              if (held) {
                yield* Deferred.succeed(held.entered, true);
                yield* Deferred.await(held.release);
              }

              return read;
            }),
          put: (e: { key: string; sessionID: string; value: string }) =>
            Effect.sync(() => {
              const map = entries.get(e.sessionID) ?? new Map<string, string>();
              entries.set(e.sessionID, map.set(e.key, e.value));
            }),
          remove: (e: { key: string; sessionID: string }) =>
            Effect.sync(() => {
              entries.get(e.sessionID)?.delete(e.key);
            }),
        },
      },
      interrupt: () => Effect.void,
      synthetic: () => Effect.void,
    },
  });

  return {
    holdList: (
      entered: Deferred.Deferred<true>,
      release: Deferred.Deferred<true>
    ) => {
      hold = { entered, release };
    },
    host,
    /** The seal id a session's marker names, if any. */
    marker: (session: SessionId) => entries.get(session)?.get(SEAL_ENTRY),
    /** Puts a marker on a session as an earlier review's Binding would have. */
    plant: (session: SessionId, seal: SealId) => {
      const map = entries.get(session) ?? new Map<string, string>();
      entries.set(
        session,
        map.set(SEAL_ENTRY, `Active Directorate containment seal ${seal}`)
      );
    },
  };
};

const bureauServices = (host: Plugin.Context) =>
  Layer.build(
    bureauLayer.pipe(
      Layer.provideMerge(Layer.succeed(Host, host)),
      Layer.provideMerge(platformLayer),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: stateDir })
        )
      )
    )
  );

/** One activation over `host`: the bureau, and its session Bindings with a filer that `filing` stands in for. */
const activation = (
  host: Plugin.Context,
  filing: Effect.Effect<void> = Effect.void
) =>
  Effect.gen(function* built() {
    const services = yield* bureauServices(host);

    const binding = yield* bindings(
      () => filing,
      () => Effect.void
    ).pipe(Effect.provide(services));

    return { binding, services };
  });

/** Stores `seal` with an empty ledger. */
const stored = (seal: Seal) =>
  Records.use((store) =>
    store.create(seal.id, store.saveBoth(seal, emptyLedger))
  );

/** A review owned by `owner`, open unless `reported`. */
const review = (owner: SessionId, reported = false) =>
  bareSeal({
    budgetMinutes: 60,
    createdAt: T0,
    deadline: DateTime.add(T0, { minutes: 60 }),
    host: stateDir,
    id: freshId(),
    ownerSession: owner,
    ...(reported && { reportedAt: DateTime.add(T0, { minutes: 5 }) }),
  });

/** Waits, in real time, until `check` holds. */
const eventually = (check: () => boolean) =>
  Effect.gen(function* poll() {
    for (let tries = 0; tries < 400 && !check(); tries += 1) {
      yield* Effect.promise(() => delay(5));
    }

    return check();
  });

test("an old review's epilogue in one activation cannot erase the newer review's marker another activation wrote", (t) =>
  runPromise(
    Effect.gen(function* acrossActivations() {
      const { holdList, host, marker, plant } = sharedHost();
      const lead = SessionIdSchema.make("ses_markers-lead");
      const other = SessionIdSchema.make("ses_markers-other");
      const first = yield* activation(host);
      const second = yield* activation(host);
      const old = review(lead, true);
      const newer = review(other);

      const handover = yield* Deferred.make<true>();

      const firstClaims = yield* WriterClaims.pipe(
        Effect.provide(first.services)
      );

      const { claim } = firstClaims;

      const observeClaim: typeof claim = (key, holder, stepDown) =>
        claim(
          key,
          holder,
          key === bindingClaim(lead)
            ? () => {
                const stopped = stepDown();
                Deferred.doneUnsafe(handover, Effect.succeed(true));

                return stopped;
              }
            : stepDown
        );

      t.mock.method(firstClaims, "claim", observeClaim);

      yield* stored(old).pipe(Effect.provide(first.services));
      yield* stored(newer).pipe(Effect.provide(first.services));
      plant(lead, old.id);

      // The old review's epilogue, in the first activation: its owner's marker is read, and held there.
      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();
      holdList(entered, release);

      const closing = yield* SessionMarkers.use((markers) =>
        markers.close(old)
      ).pipe(Effect.provide(first.services), Effect.forkChild);

      yield* Deferred.await(entered);

      // The second activation's Binding takes the newer review over for the same session and records it.
      const taking = yield* second.binding
        .start(Actor.make({ agent: "directorate_liaison", session: lead }), {
          resume: newer.id,
        })
        .pipe(Effect.provide(second.services), Effect.forkChild);

      // The epilogue owns the marker until the second activation asks its Binding to step down.
      // A start that bypasses that handover can instead finish writing the newer marker first.
      const beforeRelease = yield* Effect.raceFirst(
        Deferred.await(handover),
        Fiber.join(taking)
      ).pipe(
        Effect.map(() => marker(lead)),
        Effect.ensuring(Deferred.succeed(release, true))
      );

      yield* Fiber.join(taking);
      yield* Fiber.join(closing);

      assert.equal(
        beforeRelease,
        `Active Directorate containment seal ${old.id}`,
        "the old review keeps its marker while its epilogue holds the Binding"
      );
      assert.ok(
        yield* eventually(() => marker(lead)?.includes(newer.id) === true),
        "the newer review's marker stays"
      );
      assert.equal(
        yield* SessionHints.use((hints) => hints.sealHint(lead)).pipe(
          Effect.provide(first.services)
        ),
        newer.id,
        "every activation is routed to it: the Binding hints it process-wide"
      );
    }).pipe(Effect.scoped)
  ));

test("close releases hints and compares markers inline only until the Binding clearer registers", async () => {
  await runPromise(
    Effect.gen(function* closeWithoutBinding() {
      const { host, marker, plant } = sharedHost();
      const services = yield* bureauServices(host);
      const markers = yield* SessionMarkers.pipe(Effect.provide(services));
      const bureau = yield* ReviewBureau.pipe(Effect.provide(services));
      const hints = yield* SessionHints.pipe(Effect.provide(services));
      const owner = SessionIdSchema.make("ses_markers-no-binding");
      const closing = review(owner, true);
      const other = review(owner);

      plant(owner, other.id);
      yield* markers.close(closing);
      assert.equal(
        marker(owner),
        `Active Directorate containment seal ${other.id}`,
        "a different owner marker survives close without a Binding clearer"
      );

      plant(owner, closing.id);
      yield* hints.hintSeal(owner, closing.id);
      yield* markers.close(closing);
      assert.equal(
        marker(owner),
        undefined,
        "the matching owner marker is removed without a Binding clearer"
      );
      assert.equal(yield* hints.sealHint(owner), undefined);

      const notified =
        yield* Deferred.make<
          readonly [SessionId, SealId, SealId | undefined]
        >();

      yield* bureau.markers.clearWith((session, seal) =>
        Effect.gen(function* receiveClear() {
          const hint = yield* hints.sealHint(session);

          yield* Deferred.succeed(notified, [session, seal, hint]);
        })
      );

      plant(owner, closing.id);
      yield* hints.hintSeal(owner, closing.id);
      yield* markers.close(closing);

      assert.equal(
        yield* Deferred.isDone(notified),
        true,
        "close uses the installed receiver"
      );
      assert.deepEqual(
        yield* Deferred.await(notified),
        [owner, closing.id, undefined],
        "the installed receiver gets the exact session and seal after hint release"
      );
      assert.equal(
        marker(owner),
        `Active Directorate containment seal ${closing.id}`,
        "close does not clear the marker itself after registration"
      );
    }).pipe(Effect.scoped)
  );
});

test("a marker clear asked while the session's Binding is changing its review is applied once the change is done", () =>
  runPromise(
    Effect.gen(function* midChange() {
      const { host, marker, plant } = sharedHost();
      const lead = SessionIdSchema.make("ses_markers-mid");
      const filing = yield* Deferred.make<true>();
      const filed = yield* Deferred.make<true>();

      const { binding, services } = yield* activation(
        host,
        Deferred.succeed(filing, true).pipe(
          Effect.andThen(Deferred.await(filed)),
          Effect.asVoid
        )
      );

      const prior = review(lead);
      const next = review(lead);

      yield* stored(prior).pipe(Effect.provide(services));
      yield* stored(next).pipe(Effect.provide(services));
      plant(lead, prior.id);

      // A replacement a stop interrupted after its new review committed: the Binding finishes it, filing the prior.
      mkdirSync(path.join(stateDir, ".bindings"), { recursive: true });
      writeFileSync(
        path.join(stateDir, ".bindings", `${encodeURIComponent(lead)}.json`),
        yield* Schema.encodeEffect(Schema.fromJsonString(BindingIntent))(
          BindingIntent.make({
            kind: "replace",
            link: "none",
            priorOwner: lead,
            priorSeal: prior.id,
            proposed: next.id,
            session: lead,
            version: 1,
          })
        )
      );

      const recovering = yield* binding.recover.pipe(
        Effect.provide(services),
        Effect.forkChild
      );

      yield* Deferred.await(filing);

      // Mid-change (retiring the prior review), a review of the session's closes and asks its marker cleared.
      yield* SessionMarkers.use((markers) =>
        markers.close(Seal.make({ ...next, reportedAt: T0 }))
      ).pipe(Effect.provide(services));
      yield* Effect.promise(() => delay(50));
      assert.ok(marker(lead)?.includes(prior.id), "not applied mid-change");

      // The change records the new review; the clear, applied after it, finds the marker naming it and removes it.
      yield* Deferred.succeed(filed, true);
      yield* Fiber.join(recovering);

      assert.ok(
        yield* eventually(() => marker(lead) === undefined),
        "applied once the change was done"
      );
    }).pipe(Effect.scoped)
  ));

test("a session's Binding coming up with no change pending rebuilds the session's hint from its marker, and clears a marker left on a reported review", () =>
  runPromise(
    Effect.gen(function* rehinted() {
      const shared = sharedHost();
      const { services } = yield* activation(shared.host);
      const claims = yield* SessionHints.pipe(Effect.provide(services));
      const markers = yield* SessionMarkers.pipe(Effect.provide(services));
      const stale = SessionIdSchema.make("ses_rehint-stale");
      const live = SessionIdSchema.make("ses_rehint-live");

      // A marker a cut-off clear left on a reported review, with its hint; and an open review's marker with no hint.
      const reported = review(stale, true);
      const open = review(live);
      const told = [review(stale, true), review(live, true)];

      for (const seal of [reported, open, ...told]) {
        yield* stored(seal).pipe(Effect.provide(services));
      }

      shared.plant(stale, reported.id);
      yield* claims.hintSeal(stale, reported.id);
      shared.plant(live, open.id);

      // Each session's Binding comes up to clear another review's marker: it has no change pending.
      for (const seal of told) {
        yield* markers.close(seal);
      }

      assert.ok(
        yield* eventually(() => shared.marker(stale) === undefined),
        "the marker left on the reported review is cleared"
      );
      assert.equal(yield* claims.sealHint(stale), undefined);
      assert.ok(
        yield* eventually(() => shared.marker(live) !== undefined),
        "the open review's marker stays"
      );
      let hinted = yield* claims.sealHint(live);

      for (let tries = 0; tries < 400 && hinted !== open.id; tries += 1) {
        yield* Effect.promise(() => delay(5));
        hinted = yield* claims.sealHint(live);
      }

      assert.equal(
        hinted,
        open.id,
        "the session is hinted to the open review again"
      );
    }).pipe(Effect.scoped)
  ));
