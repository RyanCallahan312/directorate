import { test } from "bun:test";
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Deferred, Effect, FileSystem, Layer, Option, Stream } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import plugin from "../../src/index.ts";
import { ToolCatalog } from "../../src/platform/platform.ts";
import {
  harness,
  orTestEnd,
  present,
  repo,
  secondsToSettle,
  settled,
} from "../harness.ts";
import { runPromise, testSignal } from "../logs.ts";

const withClock = async (
  body: (
    run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
    adjust: (duration: Duration.Input) => Promise<void>,
    fs: FileSystem.FileSystem
  ) => Promise<void>
) => {
  await runPromise(
    Effect.gen(function* lifecycleClock() {
      yield* TestClock.setTime(Date.now());
      const context = yield* Effect.context();
      const fs = yield* FileSystem.FileSystem;

      const run = async <A, E>(effect: Effect.Effect<A, E>) =>
        await runPromise(effect.pipe(Effect.provideContext(context)));

      yield* Effect.promise(async () => {
        await body(
          run,
          async (duration) => {
            await run(TestClock.adjust(duration));
          },
          fs
        );
      });
    }).pipe(
      Effect.provide(Layer.merge(TestClock.layer(), NodeFileSystem.layer))
    )
  );
};

test(
  "the root publishes the tool catalog before transforming tools and starts only after the final access hook installs",
  { timeout: 15_000 },
  async () => {
    await withClock(async (run, adjust) => {
      const entered = Deferred.makeUnsafe<true>();
      const release = Deferred.makeUnsafe<true>();
      const firstPull = Deferred.makeUnsafe<true>();
      let catalogAtTransform: boolean | undefined;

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
                host.event
                  .subscribe(filter)
                  .pipe(Stream.onStart(Deferred.succeed(firstPull, true))),
            },
            permission: {
              ...host.permission,
              hook: (name, handler) =>
                Deferred.succeed(entered, true).pipe(
                  Effect.andThen(orTestEnd(Deferred.await(release))),
                  Effect.andThen(host.permission.hook(name, handler))
                ),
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
        assert.equal(
          await Promise.race([
            run(orTestEnd(Deferred.await(entered))),
            loading,
          ]),
          true
        );
        assert.equal(
          catalogAtTransform,
          false,
          "the real catalog already excludes configure at tool transformation"
        );
        await secondsToSettle(
          run(orTestEnd(Deferred.await(firstPull))),
          adjust,
          2
        );
        assert.equal(
          await run(Deferred.isDone(firstPull)),
          false,
          "the host has not pulled while its last real hook installation is held"
        );
      } finally {
        await run(Deferred.succeed(release, true));
        await loading;
      }

      const h = await loading;

      await h.deleteSession("after-registration");
      assert.equal(
        await run(Deferred.isDone(firstPull)),
        true,
        "the installed activation does pull and handle events"
      );
    });
  }
);

const bootFs = (fs: FileSystem.FileSystem, trace: string[]) =>
  FileSystem.FileSystem.of({
    ...fs,
    readDirectory: (directory, options) =>
      Effect.gen(function* readForBoot() {
        const current = yield* Effect.option(Effect.currentSpan);

        if (
          Option.isSome(current) &&
          current.value.name === "Records.openSeals"
        ) {
          trace.push("open seals");
        }

        if (directory.endsWith("/.bindings")) {
          trace.push("binding intents");
        }

        return yield* fs.readDirectory(directory, options);
      }),
  });

test(
  "the root serves tools without a review adoption or binding intent scan",
  { timeout: 15_000 },
  async () => {
    await withClock(async (run, adjust, fs) => {
      const trace: string[] = [];
      const files = bootFs(fs, trace);

      const h = await harness(
        repo(),
        undefined,
        async (effect) =>
          await run(
            Effect.provideService(effect, FileSystem.FileSystem, files)
          ),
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

      await settled(adjust, testSignal());
      const listed = await h.call("directorate_ledger_list", {});
      assert.equal(
        listed.content,
        "No Directorate seals found for this repository."
      );
      assert.deepEqual(trace, []);
    });
  }
);

test("the registered Review prefix uses the activation catalog rather than a conflicting request catalog", async () => {
  let invoking = false;

  const request = ToolCatalog.of({
    declare: () => Effect.void,
    harness: (name) => Effect.succeed(name === "directorate_configure"),
    keeps: () => Effect.succeed(false),
  });

  const run = async <A, E>(effect: Effect.Effect<A, E>) =>
    await runPromise(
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

        return yield* Effect.all(
          [
            catalog.value.harness("directorate_configure"),
            catalog.value.harness("directorate_diff"),
          ],
          { concurrency: 1 }
        );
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
