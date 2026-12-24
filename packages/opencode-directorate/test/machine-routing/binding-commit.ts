import { onTestFinished, spyOn, test } from "bun:test";
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Deferred, Effect, FileSystem, Path, Schema } from "effect";
import type { SnapshotFrom } from "xstate";

import { bindingMachine } from "../../src/review/binding/machine.ts";
import { SealJson } from "../../src/seal/record.ts";
import { harness, repo, settled, state, testWorld } from "../harness.ts";
import { runPromise, testSignal } from "../logs.ts";

type BindingSnapshot = SnapshotFrom<typeof bindingMachine>;

test("routing: Binding keeps the real pair commit in flight after caller cancellation", async () => {
  const signal = testSignal();

  const real = await runPromise(
    Effect.service(FileSystem.FileSystem).pipe(
      Effect.provide(NodeFileSystem.layer)
    )
  );

  const paths = Effect.runSync(Path.Path.pipe(Effect.provide(NodePath.layer)));

  const beforeRename = Deferred.makeUnsafe<string>();
  const release = Deferred.makeUnsafe<true>();

  const cancelled =
    Deferred.makeUnsafe<readonly [BindingSnapshot, BindingSnapshot]>();

  const journals: string[] = [];

  const disk = FileSystem.FileSystem.of({
    ...real,
    rename: (from, to) => {
      if (
        !to.startsWith(`${state}${paths.sep}`) ||
        paths.basename(to) !== "commit.json"
      ) {
        return real.rename(from, to);
      }

      return Deferred.succeed(beforeRename, to).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(real.rename(from, to)),
        Effect.tap(() => Effect.sync(() => journals.push(to)))
      );
    },
  });

  const withDisk = async <A, E>(
    effect: Effect.Effect<A, E>,
    options?: Effect.RunOptions
  ) =>
    await runPromise(
      effect.pipe(Effect.provideService(FileSystem.FileSystem, disk)),
      options
    );

  const h = await harness(repo(), undefined, withDisk);
  const session = h.S("lead");

  const transition: (
    ...args: Parameters<typeof bindingMachine.transition>
  ) => [BindingSnapshot, unknown[]] =
    bindingMachine.transition.bind(bindingMachine);

  const spy = spyOn(bindingMachine, "transition").mockImplementation(
    (...args: Parameters<typeof transition>) => {
      const [before, event] = args;
      const result = transition(...args);
      const [after] = result;

      if (before.context.session === session && event.type === "cancel") {
        Deferred.doneUnsafe(
          cancelled,
          Effect.succeed([before, after] as const)
        );
      }

      return result;
    }
  );

  onTestFinished(() => {
    spy.mockRestore();
  });

  const caller = new AbortController();

  const start = async () => {
    try {
      await h.call(
        "directorate_seal",
        { target: { kind: "local" } },
        "directorate_liaison",
        "lead",
        async (effect) => await withDisk(effect, { signal: caller.signal })
      );

      return "answered";
    } catch {
      return caller.signal.aborted ? "cancelled" : "failed before cancellation";
    }
  };

  const starting = start();

  try {
    const journal = await runPromise(Deferred.await(beforeRename), { signal });
    assert.equal(
      await runPromise(real.exists(journal), { signal }),
      false,
      "the journal rename is still held"
    );
    caller.abort();

    const [before, after] = await runPromise(Deferred.await(cancelled), {
      signal,
    });

    assert.equal(
      before.hasTag("busy"),
      true,
      "caller cancellation reaches a busy writer"
    );
    assert.equal(
      after.hasTag("busy"),
      true,
      "cancellation cannot release the writer before the commit finishes"
    );
    assert.deepEqual(journals, [], "no publish before release");

    await runPromise(Deferred.succeed(release, true));
    assert.equal(await starting, "cancelled");
    await settled(undefined, signal);
    assert.deepEqual(
      journals,
      [journal],
      "the cancelled caller's uncancellable journal publishes exactly once"
    );

    const written = paths.join(paths.dirname(journal), "seal.json");

    const seal = Schema.decodeSync(SealJson)(
      await runPromise(real.readFileString(written), { signal })
    );

    assert.equal(seal.ownerSession, session);
    assert.ok(
      testWorld()
        .entries.get(session)
        ?.get("directorate-seal")
        ?.includes(seal.id) === true,
      "Binding finishes the committed seal's marker"
    );
  } finally {
    await runPromise(Deferred.succeed(release, true));
    await starting;
  }
});
