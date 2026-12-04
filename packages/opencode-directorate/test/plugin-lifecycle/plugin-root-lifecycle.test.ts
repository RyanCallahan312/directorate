import { test } from "bun:test";
import assert from "node:assert/strict";
import path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem, Layer, Option, Stream } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import plugin from "../../src/index.ts";
import { ToolCatalog } from "../../src/platform/platform.ts";
import {
  harness,
  present,
  releasable,
  repo,
  secondsToSettle,
  settled,
  state,
} from "../harness.ts";
import { expectWarnings, runPromise, testSignal } from "../logs.ts";

const withClock = (
  body: (
    run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
    adjust: (duration: Duration.Input) => Promise<void>,
    fs: FileSystem.FileSystem
  ) => Promise<void>
) =>
  runPromise(
    Effect.gen(function* lifecycleClock() {
      yield* TestClock.setTime(Date.now());
      const context = yield* Effect.context<never>();
      const fs = yield* FileSystem.FileSystem;

      const run = <A, E>(effect: Effect.Effect<A, E>) =>
        runPromise(effect.pipe(Effect.provideContext(context)));

      yield* Effect.promise(() =>
        body(run, (duration) => run(TestClock.adjust(duration)), fs)
      );
    }).pipe(
      Effect.provide(Layer.merge(TestClock.layer(), NodeFileSystem.layer))
    )
  );

test(
  "the root publishes the tool catalog before transforming tools and starts only after the final access hook installs",
  { timeout: 15_000 },
  () =>
    withClock(async (run, adjust) => {
      const entered = Promise.withResolvers<true>();
      const release = Promise.withResolvers<true>();
      const firstPull = Promise.withResolvers<true>();
      let catalogAtTransform: boolean | undefined;
      let pulled = false;

      const loading = harness(
        repo(),
        undefined,
        run,
        undefined,
        undefined,
        undefined,
        (host) =>
          plugin.effect({
            ...host,
            event: {
              ...host.event,
              subscribe: (filter) =>
                host.event.subscribe(filter).pipe(
                  Stream.onStart(
                    Effect.sync(() => {
                      pulled = true;
                      firstPull.resolve(true);
                    })
                  )
                ),
            },
            permission: {
              ...host.permission,
              hook: (name, handler) =>
                Effect.promise(() => {
                  entered.resolve(true);

                  return releasable(release.promise);
                }).pipe(Effect.andThen(host.permission.hook(name, handler))),
            },
            tool: {
              ...host.tool,
              transform: (transform) =>
                Effect.gen(function* catalogWhenHostReceivesTools() {
                  const catalog = yield* Effect.serviceOption(ToolCatalog);

                  if (Option.isSome(catalog)) {
                    catalogAtTransform = yield* catalog.value.harness(
                      "directorate_configure"
                    );
                  }

                  return yield* host.tool.transform(transform);
                }),
            },
          })
      );

      try {
        assert.equal(await Promise.race([entered.promise, loading]), true);
        assert.equal(
          catalogAtTransform,
          false,
          "the real catalog already excludes configure at tool transformation"
        );
        await secondsToSettle(firstPull.promise, adjust, 2);
        assert.equal(
          pulled,
          false,
          "the host has not pulled while its last real hook installation is held"
        );
      } finally {
        release.resolve(true);
        await loading;
      }

      const h = await loading;

      await h.deleteSession("after-registration");
      assert.equal(
        pulled,
        true,
        "the installed activation does pull and handle events"
      );
    })
);

const bootFs = (fs: FileSystem.FileSystem, trace: string[]) =>
  FileSystem.FileSystem.of({
    ...fs,
    readDirectory: (directory, options) =>
      Effect.gen(function* readForBoot() {
        const current = yield* Effect.option(Effect.currentSpan);

        if (Option.isSome(current)) {
          const { name, parent } = current.value;

          if (
            name === "Records.openSeals" &&
            Option.isSome(parent) &&
            "name" in parent.value &&
            parent.value.name === "Review.boot"
          ) {
            const first = !trace.includes("review");
            trace.push("review");

            if (first) {
              return yield* Effect.die(new Error("held root boot read failed"));
            }
          } else if (name === "Records.gc") {
            trace.push("gc");
          }
        }

        if (directory === path.join(state, ".bindings")) {
          trace.push("binding");
        }

        return yield* fs.readDirectory(directory, options);
      }),
  });

test(
  "a real Bureau boot failure fences tools and skips later boot work until the 15-second retry",
  { timeout: 15_000 },
  () =>
    withClock(async (run, adjust, fs) => {
      expectWarnings(
        /the boot scan failed; it runs again in 15 seconds[\s\S]*held root boot read failed/u
      );

      const trace: string[] = [];
      const files = bootFs(fs, trace);

      const h = await harness(
        repo(),
        undefined,
        (effect) =>
          run(Effect.provideService(effect, FileSystem.FileSystem, files)),
        undefined,
        undefined,
        undefined,
        (host) =>
          plugin.effect({
            ...host,
            storage: {
              ...host.storage,
              scan: (filter) =>
                Effect.suspend(() => {
                  if (filter.prefix === "ship:") {
                    trace.push("ship");
                  }

                  return host.storage.scan(filter);
                }),
            },
          })
      );

      const fenced = () =>
        assert.rejects(
          h.call("directorate_ledger_list", {}),
          /could not finish adopting/u,
          "tools stay fenced after the real boot fault"
        );

      await fenced();
      assert.deepEqual(
        trace,
        ["review"],
        "later boot slots do not run after Bureau fails"
      );
      await adjust("14999 millis");
      await fenced();
      assert.deepEqual(
        trace,
        ["review"],
        "there is no retry before the boundary"
      );

      await adjust("1 millis");
      await settled(adjust, testSignal());
      await h.call("directorate_ledger_list", {});
      assert.deepEqual(
        trace,
        ["review", "review", "ship", "binding", "gc"],
        "the retry executes the remaining real boot slots once"
      );
    })
);

test("the registered Review prefix uses the activation catalog rather than a conflicting request catalog", async () => {
  let invoking = false;

  const request = ToolCatalog.of({
    declare: () => Effect.void,
    harness: (name) => Effect.succeed(name === "directorate_configure"),
    keeps: () => Effect.succeed(false),
  });

  const run = <A, E>(effect: Effect.Effect<A, E>) =>
    runPromise(
      invoking ? Effect.provideService(effect, ToolCatalog, request) : effect
    );

  const h = await harness(repo(), undefined, run);
  const tools = { directorate_configure: {}, directorate_diff: {} };

  invoking = true;
  assert.deepEqual(
    await run(
      Effect.gen(function* inspectRequestCatalog() {
        const catalog = yield* Effect.serviceOption(ToolCatalog);
        assert.ok(Option.isSome(catalog), "the request catalog is installed");

        return yield* Effect.all([
          catalog.value.harness("directorate_configure"),
          catalog.value.harness("directorate_diff"),
        ]);
      })
    ),
    [true, false],
    "the invocation really carries the opposite answers"
  );
  await present(h.hooks["session.context"])({
    agent: "build",
    messages: [],
    sessionID: h.S("lead"),
    system: [],
    tools,
  });
  assert.deepEqual(
    Object.keys(tools),
    ["directorate_configure"],
    "the captured activation catalog wins at the real hook"
  );
});
