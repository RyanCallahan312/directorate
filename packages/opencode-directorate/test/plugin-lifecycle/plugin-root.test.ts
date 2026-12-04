import { test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import {
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
  Stream,
  Tracer,
} from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import plugin from "../../src/index.ts";
import { shipClaim } from "../../src/platform/claims.ts";
import { LEASE_FILE } from "../../src/records/lease/file.ts";
import { ShipState } from "../../src/workflow/ship/state.ts";
import {
  globalSettings,
  harness,
  present,
  releasable,
  repo,
  sealOf,
  secondsToSettle,
  settled,
  state,
  testWorld,
} from "../harness.ts";
import type { Harness } from "../harness.ts";
import { expectWarnings, runPromise, testSignal } from "../logs.ts";
import { useProcessClaims, writerCapabilities } from "../process-claims.ts";

type Observe = (step: string) => void;

const observeDisk = (
  fs: FileSystem.FileSystem,
  observe: Observe,
  beforeBootRead: Effect.Effect<void>
) =>
  FileSystem.FileSystem.of({
    ...fs,
    readDirectory: (directory, options) =>
      Effect.gen(function* observedRead() {
        const current = yield* Effect.option(Effect.currentSpan);

        if (
          Option.isSome(current) &&
          current.value.name === "Records.openSeals"
        ) {
          const { parent } = current.value;

          if (Option.isSome(parent) && "name" in parent.value) {
            if (parent.value.name === "Review.gap") {
              observe("review gap read");
            } else if (parent.value.name === "Review.boot") {
              observe("review boot read");
              yield* beforeBootRead;
            }
          }
        }

        if (directory === path.join(state, ".bindings")) {
          observe("binding intent scan");
        }

        return yield* fs.readDirectory(directory, options);
      }),
  });

const observedEntry =
  (
    observe: Observe,
    beforeShipScan: (pulls: number) => Effect.Effect<void>
  ): typeof plugin.effect =>
  (host) => {
    let pulls = 0;

    return plugin.effect({
      ...host,
      event: {
        ...host.event,
        subscribe: (filter) =>
          host.event.subscribe(filter).pipe(
            Stream.onStart(
              Effect.sync(() => {
                pulls += 1;
                observe(`host pull ${pulls}`);
              })
            )
          ),
      },
      permission: {
        ...host.permission,
        hook: (name, handler) =>
          host.permission
            .hook(name, handler)
            .pipe(
              Effect.tap(() =>
                Effect.sync(() => observe("access hook installed"))
              )
            ),
      },
      storage: {
        ...host.storage,
        scan: (filter) => {
          const read = host.storage.scan(filter);

          return Effect.suspend(() =>
            filter.prefix === "ship:"
              ? beforeShipScan(pulls).pipe(Effect.andThen(read))
              : read
          );
        },
      },
    });
  };

const withRoot = (
  body: (
    load: (
      beforeShipScan?: (pulls: number) => Effect.Effect<void>,
      beforeBootRead?: Effect.Effect<void>
    ) => Promise<Harness>,
    adjust: (duration: Duration.Input) => Promise<void>,
    trace: string[]
  ) => Promise<void>
) =>
  runPromise(
    Effect.gen(function* rootClock() {
      yield* TestClock.setTime(Date.now());
      const context = yield* Effect.context<never>();
      const tracer = yield* Effect.tracer;
      const fs = yield* FileSystem.FileSystem;
      const trace: string[] = [];

      const observe: Observe = (step) => {
        trace.push(step);
      };

      const watched = Tracer.make({
        context: tracer.context,
        span(options) {
          observe(options.name);

          return tracer.span(options);
        },
      });

      const run = Effect.runPromiseWith(context);

      const load = (
        beforeShipScan = (_pulls: number) => Effect.void,
        beforeBootRead = Effect.void
      ) => {
        const files = observeDisk(fs, observe, beforeBootRead);

        return harness(
          repo(),
          undefined,
          (effect) =>
            runPromise(
              effect.pipe(
                Effect.provideService(Tracer.Tracer, watched),
                Effect.provideService(FileSystem.FileSystem, files),
                Effect.provideContext(context)
              )
            ),
          undefined,
          undefined,
          undefined,
          observedEntry(observe, (pulls) =>
            Effect.sync(() => observe(`ship scan at pull ${pulls}`)).pipe(
              Effect.andThen(beforeShipScan(pulls))
            )
          )
        );
      };

      yield* Effect.promise(() =>
        body(load, (duration) => run(TestClock.adjust(duration)), trace)
      );
    }).pipe(
      Effect.provide(Layer.merge(TestClock.layer(), NodeFileSystem.layer))
    )
  );

const childStatus = (seal: string) =>
  Schema.decodeSync(
    Schema.fromJsonString(
      Schema.Struct({
        children: Schema.Array(Schema.Struct({ status: Schema.String })),
      })
    )
  )(readFileSync(path.join(state, seal, "seal.json"), "utf-8")).children.map(
    ({ status }) => status
  );

const launchChild = async (h: Harness) => {
  const sealed = await h.call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);

  await h.launch(
    "c1",
    "directorate_auditor",
    "seal: x\nquestion: q1",
    "child",
    "running"
  );
  h.projectOutcome("started", "child");
  assert.deepEqual(childStatus(seal), ["running"]);

  return seal;
};

const select = (trace: string[], ...steps: string[]) =>
  trace.filter((step) => steps.includes(step));

const openTrace = (trace: string[]) =>
  select(
    trace,
    "host pull 2",
    "ship scan at pull 2",
    "review gap read",
    "live receipt"
  );

const hold = (pending: Promise<true>) =>
  Effect.promise(() => releasable(pending)).pipe(Effect.asVoid);

const shipStatus = (h: Harness, session: string) =>
  Schema.decodeUnknownSync(ShipState)(
    present(testWorld().storage.get(`ship:${h.S(session)}`))
  ).status;

const makeActiveShip = async (h: Harness, session: string) => {
  await h.createSession(session, "build");
  await h.ship("", session);
  await h.deliver(session);
  assert.equal(shipStatus(h, session), "active");
};

const retireWriter = async (h: Harness, session: string) => {
  const claim = shipClaim(h.S(session));

  await runPromise(
    useProcessClaims((claims) => claims.yield(claim)).pipe(
      Effect.provide(writerCapabilities)
    )
  );
  assert.equal(
    await runPromise(
      useProcessClaims((claims) => claims.holderOf(claim)).pipe(
        Effect.provide(writerCapabilities)
      )
    ),
    undefined,
    "the event will take the real cold Ship storage path"
  );
};

const failPacket = (h: Harness, session: string) => ({
  created: h.projectOutcome("failed", session),
  data: { error: { message: "the turn broke" }, sessionID: h.S(session) },
  type: "session.execution.failed",
});

test(
  "the root opens Review-only while boot is held, then reopens Ship before Review",
  { timeout: 15_000 },
  () =>
    withRoot(async (load, adjust, trace) => {
      const boot = Promise.withResolvers<true>();
      const scan = Promise.withResolvers<true>();

      const h = await load(
        (pulls) => (pulls === 2 ? hold(scan.promise) : Effect.void),
        hold(boot.promise)
      );

      try {
        await h.deleteSession("initial-sentinel");
        assert.deepEqual(
          select(
            trace,
            "access hook installed",
            "host pull 1",
            "review gap read",
            "ship scan at pull 1"
          ),
          ["access hook installed", "host pull 1", "review gap read"],
          "after registration, initial gap reads Review but does not scan Ship"
        );
        assert.deepEqual(
          select(
            trace,
            "review boot read",
            "ship scan at pull 0",
            "binding intent scan",
            "Records.gc"
          ),
          ["review boot read"],
          "the later boot duties have not bypassed the held Review read"
        );
        assert.ok(
          existsSync(path.join(state, LEASE_FILE)),
          "the activation holds the real root lease"
        );
      } finally {
        boot.resolve(true);
      }

      await settled(adjust, testSignal());
      assert.deepEqual(
        select(
          trace,
          "review boot read",
          "ship scan at pull 1",
          "binding intent scan",
          "Records.gc"
        ),
        [
          "review boot read",
          "ship scan at pull 1",
          "binding intent scan",
          "Records.gc",
        ],
        "Bureau, Ship, Binding intent recovery, and GC run in boot order"
      );

      const seal = await launchChild(h);
      expectWarnings(/the host's event stream failed/u);
      h.bus.drop();
      await settled(adjust, testSignal());
      h.projectOutcome("succeeded", "child");
      assert.deepEqual(childStatus(seal), ["running"]);
      trace.length = 0;

      const receipt = h
        .deleteSession("reopen-sentinel")
        .then(() => trace.push("live receipt"));

      try {
        await adjust("5 seconds");
        assert.deepEqual(
          openTrace(trace),
          ["host pull 2", "ship scan at pull 2"],
          "reopen starts Ship gap and cannot enter Review gap or acknowledge a live event while its scan is held"
        );
      } finally {
        scan.resolve(true);
      }

      await receipt;
      await settled(undefined, testSignal());
      assert.deepEqual(openTrace(trace), [
        "host pull 2",
        "ship scan at pull 2",
        "review gap read",
        "live receipt",
      ]);
      assert.deepEqual(
        childStatus(seal),
        ["completed"],
        "reopen repaired durable Review before its own watch"
      );
    })
);

test(
  "one terminal host packet enters the cold Ship before Dispatch applies it to its Review",
  { timeout: 15_000 },
  () =>
    withRoot(async (load, adjust, trace) => {
      const h = await load();

      await makeActiveShip(h, "child");

      const seal = await launchChild(h);

      await settled(adjust, testSignal());
      await retireWriter(h, "child");

      const readGate = Promise.withResolvers<true>();
      const entered = Promise.withResolvers<true>();

      h.beforeStorageGet(async (read) => {
        if (read === `ship:${h.S("child")}`) {
          trace.push("cold ship read");
          entered.resolve(true);
          await readGate.promise;
        }
      });
      trace.length = 0;

      const handled = h.bus
        .emit(failPacket(h, "child"))
        .then(() => trace.push("live receipt"));

      try {
        await Promise.race([entered.promise, handled]);
        await adjust("0 millis");
        assert.equal(
          select(
            trace,
            "cold ship read",
            "Directorate.childEvent",
            "live receipt"
          )[0],
          "cold ship read",
          "the terminal packet must enter Ship before Review or receipt"
        );
        assert.ok(
          !trace.includes("Directorate.childEvent"),
          "Review must not start while Ship is held"
        );
        assert.ok(
          !trace.includes("live receipt"),
          "this packet has not been handled"
        );
        assert.deepEqual(childStatus(seal), ["running"]);
      } finally {
        h.beforeStorageGet();
        readGate.resolve(true);
      }

      await handled;
      await settled(undefined, testSignal());
      assert.ok(
        trace.includes("Directorate.childEvent"),
        "actual Dispatch used its captured activation context"
      );
      assert.ok(
        trace.indexOf("Directorate.childEvent") < trace.indexOf("live receipt")
      );
      assert.equal(shipStatus(h, "child"), "paused");
      assert.deepEqual(childStatus(seal), ["failed"]);
    })
);

test(
  "an overrun Ship share recovers just the session in the packet, without a fleet scan",
  { timeout: 15_000 },
  () =>
    withRoot(async (load, adjust, trace) => {
      const h = await load();

      await makeActiveShip(h, "target");
      await makeActiveShip(h, "bystander");
      await settled(adjust, testSignal());
      await retireWriter(h, "target");
      await retireWriter(h, "bystander");

      const readGate = Promise.withResolvers<true>();
      const entered = Promise.withResolvers<true>();
      let held = false;

      h.beforeStorageGet(async (key) => {
        if (key === `ship:${h.S("target")}` && !held) {
          held = true;
          entered.resolve(true);
          await readGate.promise;
        }
      });
      trace.length = 0;
      h.projectOutcome("failed", "bystander");
      expectWarnings(
        /the ship loop's share of a session\.execution\.failed event failed/u
      );

      const handled = h.bus.emit(failPacket(h, "target"));

      try {
        assert.equal(
          await Promise.race([entered.promise, handled.then(() => "receipt")]),
          true,
          "the terminal packet entered the held Ship read"
        );
        assert.equal(shipStatus(h, "target"), "active");
        assert.equal(
          await secondsToSettle(handled, adjust, 32),
          30,
          "the tap moved on at the Ship share deadline"
        );
        await handled;
        await settled(undefined, testSignal());
        assert.deepEqual(
          select(trace, "ship scan at pull 1"),
          [],
          "the missed share must not scan the fleet"
        );
        assert.equal(
          shipStatus(h, "target"),
          "paused",
          "the named Ship recovered before its watch"
        );
        assert.equal(
          shipStatus(h, "bystander"),
          "active",
          "the cold bystander was not reconciled"
        );
      } finally {
        h.beforeStorageGet();
        readGate.resolve(true);
      }
    })
);

test(
  "the two session.context callbacks execute Ship then the Review prefix with the activation's settings",
  { timeout: 15_000 },
  () =>
    withRoot(async (load, adjust, trace) => {
      mkdirSync(path.dirname(globalSettings), { recursive: true });
      writeFileSync(globalSettings, JSON.stringify({ mode: "full" }));
      const h = await load();
      await h.createSession("lead", "directorate_liaison");
      await settled(adjust, testSignal());
      const system: { text: string; type: "text" }[] = [];
      trace.length = 0;

      await present(h.hooks["session.context"])({
        agent: "directorate_liaison",
        messages: [],
        sessionID: h.S("lead"),
        system,
        tools: {},
      });

      assert.deepEqual(
        select(
          trace,
          "Directorate.shipContext",
          "Ship.load",
          "Directorate.context"
        ),
        ["Directorate.shipContext", "Ship.load", "Directorate.context"],
        "real callback bodies run in installation order even though the host names both context"
      );
      assert.deepEqual(
        system.map(({ text }) => text),
        ["[directorate settings] mode full"]
      );
    })
);
