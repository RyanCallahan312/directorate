import { afterEach, test } from "bun:test";
// SettingsStore against real files: no global config directory, an unreadable file's cause, removing a file that is
// not there, one permit per file however it is spelled, a save based on an older read refused, and no lock directory.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";

import * as NodePath from "@effect/platform-node/NodePath";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Result,
  Scheduler,
} from "effect";

import { platformLayer } from "../../src/composition.ts";
import type { Platform } from "../../src/composition.ts";
import { GitCommands } from "../../src/platform/platform.ts";
import { SettingsStore } from "../../src/settings/settings.ts";
import { SettingsChanged } from "../../src/settings/store.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";
import { makeTestDir } from "../scratch.ts";

afterEach(verifyLogs);

const { join } = Effect.runSync(Path.Path.pipe(Effect.provide(NodePath.layer)));

/** A platform under a fresh temporary directory, configured by `env` alone. */
const fresh = (env: (dir: string) => Record<string, string>) => {
  const dir = makeTestDir("directorate-settings-");

  const config = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      DIRECTORATE_STATE_DIR: join(dir, "state"),
      ...env(dir),
    })
  );

  const layer = platformLayer.pipe(Layer.provide(config));

  return {
    config,
    dir,
    run: <A, E>(effect: Effect.Effect<A, E, Platform>) =>
      runPromise(effect.pipe(Effect.provide(layer))),
  };
};

test("without a global config directory there is no global file, not a placeholder path", async () => {
  const { dir, run } = fresh(() => ({}));
  const project = join(dir, "repo");
  mkdirSync(project);

  const loaded = await run(SettingsStore.use((s) => s.load(project)));

  assert.deepEqual(loaded.files, {
    project: join(project, ".opencode", "directorate.json"),
  });
  assert.deepEqual(loaded.global, {});

  const error = await run(
    Effect.flip(SettingsStore.use((s) => s.write("global", project, {})))
  );

  assert.match(error.message, /^No global settings file/u);
});

test("a git failure other than 'not a repository' is unavailable, not a project file in the directory itself", async () => {
  const { dir, run } = fresh(() => ({}));
  // git cannot enter a directory that does not exist: a failure, not "outside any repository".
  const missing = join(dir, "missing");

  const error = await run(
    Effect.flip(SettingsStore.use((s) => s.load(missing)))
  );

  assert.match(
    error.message,
    /^Cannot find the repository of .+missing: git rev-parse failed/u
  );
  assert.ok(error.cause instanceof Error, "the git failure is kept");
});

test("an invalid settings file is unavailable, keeping the decode failure as its cause", async () => {
  const { dir, run } = fresh((d) => ({
    DIRECTORATE_SETTINGS: join(d, "directorate.json"),
  }));

  writeFileSync(join(dir, "directorate.json"), '{ "mode": "fast" }');
  mkdirSync(join(dir, "repo"));

  const error = await run(
    Effect.flip(SettingsStore.use((s) => s.load(join(dir, "repo"))))
  );

  assert.match(
    error.message,
    /directorate\.json is not valid Directorate settings: .+\. Fix it, or delete it/su
  );
  assert.ok(error.cause instanceof Error, "the decode failure is kept");
});

test("removing a settings file that is not there creates no directory and takes no lock", async () => {
  const { dir, run } = fresh((d) => ({
    DIRECTORATE_SETTINGS: join(d, "directorate.json"),
  }));

  const project = join(dir, "repo");
  mkdirSync(project);

  const out = await run(
    SettingsStore.use((s) => s.write("project", project, {}))
  );

  assert.equal(out.removed, true);
  assert.equal(out.path, join(project, ".opencode", "directorate.json"));
  assert.equal(existsSync(join(project, ".opencode")), false);
});

const activation = (config: Layer.Layer<never>, fs: FileSystem.FileSystem) =>
  SettingsStore.pipe(
    Effect.provide(
      Layer.fresh(SettingsStore.layer).pipe(Layer.provide(config))
    ),
    Effect.provideService(FileSystem.FileSystem, fs)
  );

test("two spellings of one settings file share one save permit across independent activations", async () => {
  const { config, dir, run } = fresh((d) => ({
    // The global file through a symlinked directory; the project file below is the same file by its real path.
    DIRECTORATE_SETTINGS: join(d, "link", ".opencode", "directorate.json"),
  }));

  const real = join(dir, "real");
  mkdirSync(join(real, ".opencode"), { recursive: true });
  symlinkSync(real, join(dir, "link"));

  const seen = await run(
    Effect.gen(function* racing() {
      const files = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const started = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();
      const resolvedPath = yield* Deferred.make<true>();
      const order: string[] = [];

      // The first save pauses while it writes; the second must not start writing until the first has renamed.
      const pausing = FileSystem.FileSystem.of({
        ...files,
        rename: (from, to) =>
          files
            .rename(from, to)
            .pipe(Effect.tap(() => Effect.sync(() => order.push("renamed")))),
        writeFileString: (path, text, options) =>
          Effect.sync(() => order.push(`write ${order.length}`)).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                order.length === 1
                  ? Deferred.succeed(started, true).pipe(
                      Effect.andThen(Deferred.await(release))
                    )
                  : Effect.void
              )
            ),
            Effect.andThen(files.writeFileString(path, text, options))
          ),
      });

      // Preallocate the second save's staging directory so it can reach the
      // write synchronously after path resolution if the permit lets it in.
      const staging = yield* files.makeTempDirectoryScoped({
        directory: paths.join(real, ".opencode"),
        prefix: ".directorate-settings-",
      });

      const competing = FileSystem.FileSystem.of({
        ...pausing,
        makeTempDirectoryScoped: () => Effect.succeed(staging),
        realPath: (path) =>
          files
            .realPath(path)
            .pipe(Effect.tap(() => Deferred.succeed(resolvedPath, true))),
      });

      const store = yield* activation(config, pausing);
      const other = yield* activation(config, competing);

      assert.equal(
        (yield* store.file("global", real)) ?? "",
        paths.join(dir, "link", ".opencode", "directorate.json")
      );

      const first = yield* Effect.forkChild(
        store.write("global", real, { mode: "full" })
      );

      yield* Deferred.await(started);

      const second = yield* Effect.forkChild(
        other
          .write("project", real, { mode: "code-quality" })
          .pipe(
            Effect.provideService(Scheduler.PreventSchedulerYield, true),
            Effect.result
          )
      );

      yield* reaches(
        "resolving the second save's path",
        resolvedPath,
        second
      ).pipe(
        Effect.andThen(Effect.yieldNow),
        Effect.ensuring(
          Effect.sync(() => order.push("released")).pipe(
            Effect.andThen(Deferred.succeed(release, true))
          )
        )
      );
      yield* Fiber.join(first);
      yield* Effect.fromResult(yield* Fiber.join(second));

      return order;
    }).pipe(Effect.scoped)
  );

  assert.deepEqual(seen, [
    "write 0",
    "released",
    "renamed",
    "write 3",
    "renamed",
  ]);
  assert.match(
    readFileSync(join(real, ".opencode", "directorate.json"), "utf-8"),
    /"code-quality"/u
  );
});

test("an unavailable scope path, failed read and failed replacement use the same typed error", async () => {
  const { dir, run } = fresh(() => ({}));
  const project = join(dir, ".opencode");
  mkdirSync(join(project, "directorate.json"), { recursive: true });

  const errors = await run(
    SettingsStore.use((store) =>
      Effect.all([
        Effect.flip(store.write("global", dir, { mode: "full" })),
        Effect.flip(store.load(dir)),
        Effect.flip(store.write("project", dir, { mode: "full" })),
      ])
    )
  );

  assert.deepEqual(
    errors.map((error) => error._tag),
    ["SettingsUnavailable", "SettingsUnavailable", "SettingsUnavailable"]
  );
  assert.match(errors[0].message, /^No global settings file/u);
  assert.match(errors[1].message, /directorate\.json/u);
  assert.match(errors[2].message, /^Cannot write/u);
});

test("a save based on an older read of the file is refused, keeping the newer file", async () => {
  const { dir, run } = fresh((d) => ({
    DIRECTORATE_SETTINGS: join(d, "directorate.json"),
  }));

  const at = join(dir, "directorate.json");
  const repo = join(dir, "repo");
  mkdirSync(repo);

  const error = await run(
    Effect.gen(function* edited() {
      const store = yield* SettingsStore;
      const files = yield* FileSystem.FileSystem;
      yield* store.write("global", dir, { mode: "full" });
      const { global } = yield* store.load(repo);

      // The user edits the file by hand while a dialog still holds the read above.
      yield* files.writeFileString(at, '{\n  "mode": "code-quality"\n}\n');

      return yield* store
        .write("global", dir, { mode: "default" }, global)
        .pipe(Effect.flip);
    })
  );

  assert.equal(error._tag, "SettingsChanged");
  assert.match(error.message, /changed since this dialog opened/u);
  assert.match(readFileSync(at, "utf-8"), /"code-quality"/u);
});

test("saving and removing settings never creates a lock directory, and ignores one an older version left", async () => {
  const { dir, run } = fresh((d) => ({
    DIRECTORATE_SETTINGS: join(d, "directorate.json"),
  }));

  const at = join(dir, "directorate.json");
  // A lock an older version left behind no longer holds saves up.
  mkdirSync(`${at}.lock`);
  writeFileSync(join(`${at}.lock`, "holder"), "{}");

  const project = join(dir, "repo");
  mkdirSync(project);

  await run(
    Effect.gen(function* saved() {
      const store = yield* SettingsStore;
      yield* store.write("global", dir, { mode: "full" });
      yield* store.write("project", project, { mode: "code-quality" });
      yield* store.write("project", project, {});
    })
  );

  assert.match(readFileSync(at, "utf-8"), /"full"/u);
  assert.deepEqual(
    readdirSync(join(project, ".opencode")).filter((n) => n.endsWith(".lock")),
    []
  );
  assert.deepEqual(
    readdirSync(dir).filter((n) => n.endsWith(".lock")),
    ["directorate.json.lock"],
    "the leftover is left alone, and no other lock appears"
  );
  expectWarnings();
});

const reaches = <A, E>(
  point: string,
  ready: Deferred.Deferred<true>,
  save: Fiber.Fiber<Result.Result<A, E>>
) =>
  Effect.raceFirst(
    Deferred.await(ready),
    Fiber.join(save).pipe(
      Effect.flatMap((result) =>
        Effect.die(
          new Error(
            `Save finished before ${point}: ${Result.isFailure(result) ? String(result.failure) : "unexpected success"}`
          )
        )
      )
    )
  );

test("two activations saving one settings file from the same read take turns: one saves, the other is refused", async () => {
  const { config, dir, run } = fresh((d) => ({
    DIRECTORATE_SETTINGS: join(d, "directorate.json"),
  }));

  const at = join(dir, "directorate.json");
  writeFileSync(at, '{\n  "mode": "full"\n}\n');

  const outcomes = await run(
    Effect.gen(function* twoActivations() {
      const files = yield* FileSystem.FileSystem;
      const git = yield* GitCommands;
      let currentText = yield* files.readFileString(at);
      const started = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();
      const resolvedPath = yield* Deferred.make<true>();

      // The first activation's save pauses after its check, while it writes the new file.
      const pausing = FileSystem.FileSystem.of({
        ...files,
        writeFileString: (path, text, options) =>
          Deferred.succeed(started, true).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(files.writeFileString(path, text, options)),
            Effect.tap(() =>
              Effect.sync(() => {
                currentText = text;
              })
            )
          ),
      });

      const competing = FileSystem.FileSystem.of({
        ...files,
        realPath: (path) =>
          files
            .realPath(path)
            .pipe(Effect.tap(() => Deferred.succeed(resolvedPath, true))),
        readFileString: (path, encoding) =>
          path === at && encoding === undefined
            ? Effect.sync(() => currentText)
            : files.readFileString(path, encoding),
      });

      // This fixture is outside a repository. A subprocess is not needed
      // to resolve its absent project settings before each global save.
      const [first, second] = yield* Effect.all([
        activation(config, pausing),
        activation(config, competing),
      ]).pipe(
        Effect.provideService(GitCommands, {
          ...git,
          rootOption: () => Effect.succeedNone,
        })
      );

      const { global: previous } = yield* first.load(dir);

      const saving = yield* Effect.forkChild(
        first
          .write("global", dir, { mode: "code-quality" }, previous)
          .pipe(Effect.result)
      );

      yield* reaches("writing the first save", started, saving);

      const racing = yield* Effect.forkChild(
        second
          .write("global", dir, { mode: "default" }, previous)
          .pipe(
            Effect.provideService(Scheduler.PreventSchedulerYield, true),
            Effect.result
          )
      );

      // Yield back to the second save after its path signal. A separate permit
      // reads the old file synchronously; the shared permit waits.
      yield* reaches(
        "resolving the second save's path",
        resolvedPath,
        racing
      ).pipe(
        Effect.andThen(Effect.yieldNow),
        Effect.ensuring(Deferred.succeed(release, true))
      );

      return [yield* Fiber.join(saving), yield* Fiber.join(racing)] as const;
    })
  );

  const [saved, refused] = outcomes;

  assert.ok(Result.isSuccess(saved), "the first save lands");
  assert.ok(
    Result.isFailure(refused) && refused.failure instanceof SettingsChanged,
    "the second save is refused: the file changed since it was read"
  );
  assert.match(readFileSync(at, "utf-8"), /"code-quality"/u);
});

test("revoking an already-absent settings file is a no-op even with a nonempty previous snapshot", async () => {
  const { dir, run } = fresh((d) => ({
    DIRECTORATE_SETTINGS: join(d, "directorate.json"),
  }));

  const project = join(dir, "repo");
  mkdirSync(project);

  const result = await run(
    Effect.result(
      SettingsStore.use((store) =>
        store.write("project", project, {}, { mode: "full" })
      )
    )
  );

  assert.ok(
    Result.isSuccess(result),
    "the absent target bypasses snapshot comparison"
  );
  assert.equal(result.success.removed, true);
  assert.equal(existsSync(join(project, ".opencode")), false);
});

test("unknown settings keys fail strict file decode rather than disappearing", async () => {
  const { dir, run } = fresh((d) => ({
    DIRECTORATE_SETTINGS: join(d, "directorate.json"),
  }));

  const project = join(dir, "repo");
  mkdirSync(project);
  writeFileSync(
    join(dir, "directorate.json"),
    '{"mode":"full","unrecognized":true}\n'
  );

  const result = await run(
    Effect.result(SettingsStore.use((store) => store.load(project)))
  );

  assert.ok(Result.isFailure(result));
  assert.match(result.failure.message, /unrecognized/u);
  assert.ok(result.failure.cause instanceof Error);
});
