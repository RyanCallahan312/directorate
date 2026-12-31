import { afterEach, test } from "bun:test";
// SettingsStore against real files: no global config directory, an unreadable file's cause, removing a file that is
// not there, one permit per file however it is spelled, a save based on an older read refused, and no lock directory.
import assert from "node:assert/strict";

import {
  Predicate,
  Schema,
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
import { systemError } from "effect/PlatformError";

import { platformLayer } from "../../src/composition.ts";
import { ProcessIdentity, GitCommands } from "../../src/platform/platform.ts";
import { resourcePermits } from "../../src/records/records.ts";
import { profilesOf, SettingsJson } from "../../src/settings/file.ts";
import type { Settings } from "../../src/settings/file.ts";
import { SettingsStore } from "../../src/settings/settings.ts";
import { SettingsChanged } from "../../src/settings/store.ts";
import {
  makeScratchDir,
  readText,
  scopedTest,
  writeText,
} from "../effect-test.ts";
import { expectWarnings, verifyLogs } from "../logs.ts";
import { directoryLink } from "../review-support.ts";

afterEach(verifyLogs);

/** A platform under a fresh temporary directory, configured by `env` alone. */
const fresh = Effect.fnUntraced(function* freshPlatform(
  env: (dir: string) => Record<string, string>
) {
  const path = yield* Path.Path;
  const dir = yield* makeScratchDir("directorate-settings-");

  const config = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      DIRECTORATE_STATE_DIR: path.join(dir, "state"),
      ...env(dir),
    })
  );

  const layer = platformLayer.pipe(Layer.provide(config));

  return {
    config,
    dir,
    withPlatform: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provide(layer)),
  };
});

test(
  "without a global config directory there is no global file, not a placeholder path",
  scopedTest(function* omitGlobalFile() {
    const { dir, withPlatform } = yield* fresh(() => ({}));
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const project = join(dir, "repo");
    yield* fs.makeDirectory(project);

    const loaded = yield* withPlatform(
      SettingsStore.use((s) => s.load(project))
    );

    assert.deepEqual(loaded.files, {
      project: join(project, ".opencode", "directorate.jsonc"),
    });
    assert.deepEqual(loaded.global, {});

    const error = yield* withPlatform(
      Effect.flip(SettingsStore.use((s) => s.write("global", project, {})))
    );

    assert.match(error.message, /^No global settings file/u);
  })
);

test(
  "a git failure other than 'not a repository' is unavailable, not a project file in the directory itself",
  scopedTest(function* preserveGitFailure() {
    const { dir, withPlatform } = yield* fresh(() => ({}));
    const { join } = yield* Path.Path;
    // git cannot enter a directory that does not exist: a failure, not "outside any repository".
    const missing = join(dir, "missing");

    const error = yield* withPlatform(
      Effect.flip(SettingsStore.use((s) => s.load(missing)))
    );

    assert.match(
      error.message,
      /^Cannot find the repository of .+missing: git rev-parse failed/u
    );
    assert.ok(Predicate.isError(error.cause), "the git failure is kept");
  })
);

test(
  "an invalid settings file is unavailable, keeping the decode failure as its cause",
  scopedTest(function* preserveDecodeFailure() {
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const { dir, withPlatform } = yield* fresh((d) => ({
      DIRECTORATE_SETTINGS: join(d, "directorate.json"),
    }));

    yield* writeText(join(dir, "directorate.json"), '{ "mode": "fast" }');
    yield* fs.makeDirectory(join(dir, "repo"));

    const error = yield* withPlatform(
      Effect.flip(SettingsStore.use((s) => s.load(join(dir, "repo"))))
    );

    assert.match(
      error.message,
      /directorate\.json is not valid Directorate settings: .+\. Fix it, or delete it/su
    );
    assert.ok(Predicate.isError(error.cause), "the decode failure is kept");
  })
);

test(
  "removing a settings file that is not there creates no directory and takes no lock",
  scopedTest(function* removeAbsentFile() {
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const { dir, withPlatform } = yield* fresh((d) => ({
      DIRECTORATE_SETTINGS: join(d, "directorate.json"),
    }));

    const project = join(dir, "repo");
    yield* fs.makeDirectory(project);

    const out = yield* withPlatform(
      SettingsStore.use((s) => s.write("project", project, {}))
    );

    assert.equal(out.removed, true);
    assert.equal(out.path, join(project, ".opencode", "directorate.jsonc"));
    assert.equal(yield* fs.exists(join(project, ".opencode")), false);
  })
);

const activation = (config: Layer.Layer<never>, fs: FileSystem.FileSystem) =>
  SettingsStore.pipe(
    Effect.provide(
      Layer.fresh(SettingsStore.layer).pipe(Layer.provide(config))
    ),
    Effect.provideService(FileSystem.FileSystem, fs)
  );

test(
  "two spellings of one settings file share one save permit across independent activations",
  scopedTest(function* sharePermitThroughSymlink() {
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const { config, dir, withPlatform } = yield* fresh((d) => ({
      // The global file through a symlinked directory; the project file below is the same file by its real path.
      DIRECTORATE_SETTINGS: join(d, "link", ".opencode", "directorate.jsonc"),
    }));

    const real = join(dir, "real");
    yield* fs.makeDirectory(join(real, ".opencode"), { recursive: true });
    directoryLink(real, join(dir, "link"));

    const seen = yield* withPlatform(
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
          paths.join(dir, "link", ".opencode", "directorate.jsonc")
        );

        const first = yield* Effect.forkChild(
          store.write("global", real, { mode: "deep-audit" })
        );

        yield* Deferred.await(started);

        const second = yield* Effect.forkChild(
          other
            .write("project", real, { mode: "standard" })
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
      yield* readText(join(real, ".opencode", "directorate.jsonc")),
      /"standard"/u
    );
  })
);

test(
  "an unavailable scope path, failed read and failed replacement use the same typed error",
  scopedTest(function* unifyUnavailableErrors() {
    const { dir, withPlatform } = yield* fresh(() => ({}));
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const project = join(dir, ".opencode");
    yield* fs.makeDirectory(join(project, "directorate.json"), {
      recursive: true,
    });

    const errors = yield* withPlatform(
      SettingsStore.use((store) =>
        Effect.all(
          [
            Effect.flip(store.write("global", dir, { mode: "deep-audit" })),
            Effect.flip(store.load(dir)),
            Effect.flip(store.write("project", dir, { mode: "deep-audit" })),
          ],
          { concurrency: 1 }
        )
      )
    );

    assert.deepEqual(
      errors.map((error) => error._tag),
      ["SettingsUnavailable", "SettingsUnavailable", "SettingsUnavailable"]
    );
    assert.match(errors[0].message, /^No global settings file/u);
    assert.match(errors[1].message, /directorate\.json/u);
    assert.match(errors[2].message, /^Cannot write/u);
  })
);

test(
  "a save based on an older read of the file is refused, keeping the newer file",
  scopedTest(function* refuseStaleSave() {
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const { dir, withPlatform } = yield* fresh((d) => ({
      DIRECTORATE_SETTINGS: join(d, "directorate.json"),
    }));

    const at = join(dir, "directorate.json");
    const repo = join(dir, "repo");
    yield* fs.makeDirectory(repo);

    const error = yield* withPlatform(
      Effect.gen(function* edited() {
        const store = yield* SettingsStore;
        const files = yield* FileSystem.FileSystem;
        yield* store.write("global", dir, { mode: "deep-audit" });
        const { global } = yield* store.load(repo);

        // The user edits the file by hand while a dialog still holds the read above.
        yield* files.writeFileString(at, '{\n  "mode": "standard"\n}\n');

        return yield* store
          .write("global", dir, { mode: "iterate" }, global)
          .pipe(Effect.flip);
      })
    );

    assert.equal(error._tag, "SettingsChanged");
    assert.match(error.message, /changed since this dialog opened/u);
    assert.match(yield* readText(at), /"standard"/u);
  })
);

/** A save checked against a released settings file, bounded so a save waiting on its own permit fails instead of hanging. */
const saveOverLegacy = Effect.fnUntraced(function* saveOverLegacy(
  previous: Settings
) {
  const { join } = yield* Path.Path;

  const { dir, withPlatform } = yield* fresh((d) => ({
    DIRECTORATE_SETTINGS: join(d, "directorate.json"),
  }));

  const at = join(dir, "directorate.json");
  yield* writeText(at, '{"mode":"full"}\n');

  const result = yield* withPlatform(
    SettingsStore.use((store) =>
      store.write("global", dir, { mode: "standard" }, previous)
    )
  ).pipe(
    Effect.result,
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () =>
        Effect.sync(() => {
          throw new Error("the save waited on its own permit");
        }),
    })
  );

  return { result, text: yield* readText(at) };
});

test(
  "a save checked against released settings text migrates it under the save's own permit, then saves",
  scopedTest(function* saveOverMatchingLegacy() {
    const { result, text } = yield* saveOverLegacy({ mode: "deep-audit" });

    assert.ok(Result.isSuccess(result), "the save lands");
    assert.equal(
      Schema.decodeSync(SettingsJson)(text).default_profile,
      "standard"
    );
  })
);

test(
  "a stale save checked against released settings text is refused, leaving the file migrated",
  scopedTest(function* refuseStaleOverLegacy() {
    const { result, text } = yield* saveOverLegacy({ mode: "iterate" });

    assert.ok(
      Result.isFailure(result) && Schema.is(SettingsChanged)(result.failure),
      "the save is refused: the file differs from the dialog's read"
    );
    assert.equal(text, '{\n  "mode": "deep-audit"\n}\n');
  })
);

test(
  "saving and removing settings never creates a lock directory, and ignores one an older version left",
  scopedTest(function* ignoreLegacyLock() {
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const { dir, withPlatform } = yield* fresh((d) => ({
      DIRECTORATE_SETTINGS: join(d, "directorate.json"),
    }));

    const at = join(dir, "directorate.json");
    // A lock an older version left behind no longer holds saves up.
    yield* writeText(join(`${at}.lock`, "holder"), "{}");

    const project = join(dir, "repo");
    yield* fs.makeDirectory(project);

    yield* withPlatform(
      Effect.gen(function* saved() {
        const store = yield* SettingsStore;
        yield* store.write("global", dir, { mode: "deep-audit" });
        yield* store.write("project", project, { mode: "standard" });
        yield* store.write("project", project, {});
      })
    );

    assert.match(yield* readText(at), /"deep-audit"/u);
    assert.deepEqual(
      (yield* fs.readDirectory(join(project, ".opencode"))).filter((n) =>
        n.endsWith(".lock")
      ),
      []
    );
    assert.deepEqual(
      (yield* fs.readDirectory(dir)).filter((n) => n.endsWith(".lock")),
      ["directorate.json.lock"],
      "the leftover is left alone, and no other lock appears"
    );
    expectWarnings();
  })
);

const reaches = <A, E>(
  point: string,
  ready: Deferred.Deferred<true>,
  save: Fiber.Fiber<Result.Result<A, E>>
) =>
  Effect.raceFirst(
    Deferred.await(ready),
    Fiber.join(save).pipe(
      Effect.flatMap((result) =>
        Effect.sync(() => {
          throw new Error(
            `Save finished before ${point}: ${Result.isFailure(result) ? String(result.failure) : "unexpected success"}`
          );
        })
      )
    )
  );

test(
  "two activations saving one settings file from the same read take turns: one saves, the other is refused",
  scopedTest(function* serializeCompetingSaves() {
    const { join } = yield* Path.Path;

    const { config, dir, withPlatform } = yield* fresh((d) => ({
      DIRECTORATE_SETTINGS: join(d, "directorate.json"),
    }));

    const at = join(dir, "directorate.json");
    yield* writeText(at, '{\n  "mode": "deep-audit"\n}\n');

    const outcomes = yield* withPlatform(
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
        const [first, second] = yield* Effect.all(
          [activation(config, pausing), activation(config, competing)],
          { concurrency: 1 }
        ).pipe(
          Effect.provideService(GitCommands, {
            ...git,
            rootOption: () => Effect.succeedNone,
          })
        );

        const { global: previous } = yield* first.load(dir);

        const saving = yield* Effect.forkChild(
          first
            .write("global", dir, { mode: "standard" }, previous)
            .pipe(Effect.result)
        );

        yield* reaches("writing the first save", started, saving);

        const racing = yield* Effect.forkChild(
          second
            .write("global", dir, { mode: "iterate" }, previous)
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
      Result.isFailure(refused) && Schema.is(SettingsChanged)(refused.failure),
      "the second save is refused: the file changed since it was read"
    );
    assert.match(yield* readText(at), /"standard"/u);
  })
);

test(
  "a settings save waits for a disk claim and checks the snapshot after release",
  scopedTest(function* settingsDiskClaim() {
    const { join } = yield* Path.Path;

    const { config, dir, withPlatform } = yield* fresh((d) => ({
      DIRECTORATE_SETTINGS: join(d, "directorate.jsonc"),
    }));

    const at = join(dir, "directorate.jsonc");
    yield* writeText(at, '{"mode":"standard"}');
    yield* withPlatform(
      Effect.gen(function* race() {
        const fs = yield* FileSystem.FileSystem;
        const reached = yield* Deferred.make<true>();
        let observations = 0;

        const competing = yield* activation(
          config,
          FileSystem.FileSystem.of({
            ...fs,
            readDirectory: (directory, options) =>
              fs.readDirectory(directory, options).pipe(
                Effect.tap(() => {
                  // A retry proves the first attempt observed the aged claim.
                  observations += 1;

                  return observations === 2
                    ? Deferred.succeed(reached, true)
                    : Effect.void;
                })
              ),
          })
        );

        const { global } = yield* competing.load(dir);
        const identity = yield* ProcessIdentity;

        const permits = yield* resourcePermits.pipe(
          Effect.provideService(ProcessIdentity, {
            ...identity,
            host: "peer.example",
          })
        );

        const saving = yield* Effect.gen(function* holding() {
          yield* permits.wait(join(dir, "directorate.json"));

          for (const name of yield* fs.readDirectory(dir)) {
            if (name.startsWith("directorate.json.claim-")) {
              yield* fs.utimes(join(dir, name), new Date(0), new Date(0));
            }
          }

          const peer = yield* Effect.forkChild(
            competing
              .write("global", dir, { mode: "iterate" }, global)
              .pipe(Effect.result)
          );

          yield* reaches("observing the disk claim", reached, peer);
          yield* fs.writeFileString(at, '{"mode":"deep-audit"}');

          return peer;
        }).pipe(Effect.scoped);

        const result = yield* Fiber.join(saving);
        assert.ok(
          Result.isFailure(result) && Schema.is(SettingsChanged)(result.failure)
        );
        assert.equal(yield* readText(at), '{"mode":"deep-audit"}');
      })
    );
  })
);

test(
  "revoking an already-absent settings file is a no-op even with a nonempty previous snapshot",
  scopedTest(function* revokeAbsentFile() {
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const { dir, withPlatform } = yield* fresh((d) => ({
      DIRECTORATE_SETTINGS: join(d, "directorate.json"),
    }));

    const project = join(dir, "repo");
    yield* fs.makeDirectory(project);

    const result = yield* withPlatform(
      Effect.result(
        SettingsStore.use((store) =>
          store.write("project", project, {}, { mode: "deep-audit" })
        )
      )
    );

    assert.ok(
      Result.isSuccess(result),
      "the absent target bypasses snapshot comparison"
    );
    assert.equal(result.success.removed, true);
    assert.equal(yield* fs.exists(join(project, ".opencode")), false);
  })
);

test(
  "unknown settings keys fail strict file decode rather than disappearing",
  scopedTest(function* rejectUnknownSettings() {
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const { dir, withPlatform } = yield* fresh((d) => ({
      DIRECTORATE_SETTINGS: join(d, "directorate.json"),
    }));

    const project = join(dir, "repo");
    yield* fs.makeDirectory(project);
    yield* writeText(
      join(dir, "directorate.json"),
      '{"mode":"deep-audit","unrecognized":true}\n'
    );

    const result = yield* withPlatform(
      Effect.result(SettingsStore.use((store) => store.load(project)))
    );

    assert.ok(Result.isFailure(result));
    assert.match(result.failure.message, /unrecognized/u);
    assert.ok(Predicate.isError(result.failure.cause));
  })
);

test(
  "JSONC saves preserve comments through nested edits, removal and a comment-only external edit",
  scopedTest(function* annotatedSettings() {
    const { join } = yield* Path.Path;
    const { dir, withPlatform } = yield* fresh(() => ({}));
    const at = join(dir, ".opencode", "directorate.jsonc");

    const original = [
      "// Project defaults",
      "{",
      '  "mode": "standard", // Review cadence',
      '  "panel": { /* panel notes */ "enabled": true // Panel toggle',
      "  },",
      '  "lenses": { "disabled": ["ux", /* revisit docs */ "docs",] },',
      '  "budget_minutes": { /* legacy budget note */ "standard": 30 },',
      '  "default_scope": "local" // Default target',
      "}",
      "// End of settings",
      "",
    ].join("\n");

    yield* writeText(at, original);

    yield* withPlatform(
      SettingsStore.use((store) =>
        Effect.gen(function* save() {
          const { project } = yield* store.load(dir);
          assert.equal(project.panel?.enabled, true);

          const annotated = original.replace(
            "panel notes",
            "added while dialog was open"
          );

          yield* writeText(at, annotated);
          yield* store.write("project", dir, project, project);
          const migrated = (yield* store.load(dir)).project;
          assert.equal(migrated.profiles?.["standard"]?.panel.enabled, true);
          const firstSave = yield* readText(at);
          yield* store.write("project", dir, migrated, migrated);
          assert.equal(yield* readText(at), firstSave);

          const settings: Settings = {
            mode: "iterate",
            panel: { enabled: false, models: [{ model: "prov/one" }] },
            lenses: { disabled: ["ux"] },
            default_scope: "local",
          };

          yield* store.write("project", dir, settings, migrated);
          const saved = (yield* store.load(dir)).project;
          assert.equal(saved.default_profile, "iterate");
          assert.deepEqual(
            saved.profiles?.["standard"]?.panel.models,
            settings.panel?.models
          );
          const written = yield* readText(at);

          assert.match(written, /"enabled": false/u);

          for (const comment of [
            "// Project defaults",
            "// Review cadence",
            "// Panel toggle",
            "/* added while dialog was open */",
            "/* revisit docs */",
            "/* legacy budget note */",
            "// End of settings",
          ]) {
            assert.equal(written.split(comment).length, 2, comment);
          }
        })
      )
    );
  })
);

test(
  "an existing global JSON file migrates with its comments and is never shadowed by a second filename",
  scopedTest(function* annotatedLegacySettings() {
    const { join } = yield* Path.Path;

    const { dir, withPlatform } = yield* fresh((root) => ({
      OPENCODE_CONFIG_DIR: root,
    }));

    const old = join(dir, "directorate.json");
    const current = join(dir, "directorate.jsonc");
    yield* writeText(
      old,
      '{ /* my budget */ "budget_minutes": { "default": 15 }, "mode": "full" }'
    );

    yield* withPlatform(
      SettingsStore.use((store) =>
        Effect.gen(function* migrate() {
          const { files, global } = yield* store.load(dir);
          assert.equal(files.global, old);
          assert.deepEqual(global, {
            budget_minutes: { standard: 15 },
            mode: "deep-audit",
          });
          assert.match(yield* readText(old), /\/\* my budget \*\//u);
          yield* writeText(current, "// newer\n{}");
          assert.match(
            (yield* Effect.flip(store.write("global", dir, {}))).message,
            /Both .* exist/u
          );
          assert.equal(yield* readText(current), "// newer\n{}");
        })
      )
    );
  })
);

test(
  "the boot upgrade rewrites flat settings as versioned profiles once, keeping comments and a symlinked file's link",
  scopedTest(function* upgradesFlatSettings() {
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const { dir, withPlatform } = yield* fresh((d) => ({
      OPENCODE_CONFIG_DIR: join(d, "config"),
    }));

    const linked = join(dir, "config", "directorate.json");
    const real = join(dir, "dotfiles", "settings.json");
    const project = join(dir, ".opencode", "directorate.jsonc");
    yield* writeText(
      real,
      '{ /* my budget */ "budget_minutes": { "default": 15 }, "mode": "full" }'
    );
    yield* writeText(
      project,
      '{\n  // Fast here\n  "mode": "iterate",\n  "budget_minutes": { "iterate": 4 }\n}\n'
    );
    yield* fs.makeDirectory(join(dir, "config"));
    yield* fs.symlink(real, linked);

    yield* withPlatform(
      SettingsStore.use((store) =>
        Effect.gen(function* upgradeTwice() {
          const before = (yield* store.load(dir)).effective;
          yield* store.upgrade("global", dir);
          yield* store.upgrade("project", dir);

          const upgraded = [yield* readText(real), yield* readText(project)];
          assert.match(upgraded[0] ?? "", /\/\* my budget \*\//u);
          assert.match(upgraded[1] ?? "", /\/\/ Fast here/u);

          for (const text of upgraded) {
            assert.match(text, /"version": 1\b/u);
          }

          assert.equal(yield* fs.readLink(linked), real);
          yield* store.write("global", dir, (yield* store.load(dir)).global);
          assert.equal(yield* fs.readLink(linked), real, "a save keeps it too");

          const after = yield* store.load(dir);
          assert.equal(after.global.default_profile, "deep-audit");
          assert.equal(after.global.profiles?.["standard"]?.budget_minutes, 15);
          assert.equal(after.project.default_profile, "iterate");
          assert.deepEqual(
            Object.keys(after.project.profiles ?? {}),
            ["iterate"],
            "untouched profiles stay inherited"
          );
          assert.deepEqual(profilesOf(after.effective), profilesOf(before));

          yield* store.upgrade("global", dir);
          yield* store.upgrade("project", dir);
          assert.deepEqual(
            [yield* readText(real), yield* readText(project)],
            upgraded
          );
        })
      )
    );
  })
);

test(
  "the boot upgrade of pre-V2 global and project files does not wait on its own permit",
  scopedTest(function* upgradesPreV2Files() {
    const { join } = yield* Path.Path;

    const { dir, withPlatform } = yield* fresh((d) => ({
      DIRECTORATE_SETTINGS: join(d, "directorate.json"),
    }));

    yield* writeText(join(dir, "directorate.json"), '{"mode":"full"}\n');
    yield* writeText(
      join(dir, ".opencode", "directorate.json"),
      '{"mode":"code-quality","budget_minutes":{"default":12}}\n'
    );

    const { global, project } = yield* withPlatform(
      SettingsStore.use((store) =>
        store
          .upgrade("project", dir)
          .pipe(
            Effect.andThen(store.upgrade("global", dir)),
            Effect.andThen(store.load(dir))
          )
      )
    ).pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () =>
          Effect.sync(() => {
            throw new Error("the upgrade waited on its own permit");
          }),
      })
    );

    assert.equal(global.default_profile, "deep-audit");
    assert.equal(project.default_profile, "standard");
    assert.equal(project.profiles?.["standard"]?.budget_minutes, 12);
  })
);

test(
  "saves write the settings version, 0.6 profile files without one still load, and a newer version is refused untouched",
  scopedTest(function* versionsSettings() {
    const { join } = yield* Path.Path;

    const { dir, withPlatform } = yield* fresh((d) => ({
      DIRECTORATE_SETTINGS: join(d, "directorate.json"),
    }));

    const at = join(dir, "directorate.json");
    const unversioned = '{"default_profile":"iterate"}\n';
    const newer = '{"version":2,"reviews":[]}\n';

    yield* withPlatform(
      SettingsStore.use((store) =>
        Effect.gen(function* versions() {
          yield* store.write("global", dir, { mode: "deep-audit" });
          assert.match(yield* readText(at), /^\{\n {2}"version": 1,\n/u);

          yield* writeText(at, unversioned);
          yield* store.upgrade("global", dir);
          assert.equal(
            (yield* store.load(dir)).global.default_profile,
            "iterate"
          );
          assert.equal(yield* readText(at), unversioned);

          yield* writeText(at, newer);

          for (const attempt of [
            store.load(dir),
            store.upgrade("global", dir),
            store.write("global", dir, { mode: "standard" }),
          ]) {
            const error = yield* Effect.flip(attempt);
            assert.match(
              error.message,
              /uses settings version 2, but this Directorate supports up to 1\. Update The Directorate/u
            );
            assert.equal(yield* readText(at), newer);
          }

          yield* writeText(at, '{"version":"one"}\n');
          assert.match(
            (yield* Effect.flip(store.load(dir))).message,
            /is not valid Directorate settings/u
          );
        })
      )
    );
  })
);

test(
  "the boot upgrade creates no file and leaves an empty one alone",
  scopedTest(function* skipsUnsetSettings() {
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const { dir, withPlatform } = yield* fresh((d) => ({
      OPENCODE_CONFIG_DIR: join(d, "config"),
    }));

    const at = join(dir, "config", "directorate.jsonc");
    yield* withPlatform(
      SettingsStore.use((store) => store.upgrade("global", dir))
    );
    assert.equal(yield* fs.exists(join(dir, "config")), false);

    yield* writeText(at, "{}\n");
    yield* withPlatform(
      SettingsStore.use((store) => store.upgrade("global", dir))
    );
    assert.equal(yield* readText(at), "{}\n");
  })
);

const RenameDenied = Schema.TaggedStruct("PermissionDenied", {
  method: Schema.String,
  module: Schema.String,
});

test(
  "flat settings that cannot be upgraded still load",
  scopedTest(function* loadsAfterFailedUpgrade() {
    const { join } = yield* Path.Path;

    const { config, dir, withPlatform } = yield* fresh((d) => ({
      DIRECTORATE_SETTINGS: join(d, "directorate.json"),
    }));

    const at = join(dir, "directorate.json");
    const flat = '{"mode":"deep-audit"}\n';
    yield* writeText(at, flat);

    yield* withPlatform(
      Effect.gen(function* readOnly() {
        const files = yield* FileSystem.FileSystem;

        const store = yield* activation(
          config,
          FileSystem.FileSystem.of({
            ...files,
            rename: () =>
              Effect.fail(
                systemError(
                  RenameDenied.make({ method: "rename", module: "FileSystem" })
                )
              ),
          })
        );

        const error = yield* Effect.flip(store.upgrade("global", dir));
        assert.match(error.message, /^Cannot upgrade .+directorate\.json/u);
        assert.deepEqual((yield* store.load(dir)).global, {
          mode: "deep-audit",
        });
      })
    );
    assert.equal(yield* readText(at), flat);
  })
);

test(
  "peek reads effective settings without rewriting legacy files, and upgrade leaves a standalone auto file untouched",
  scopedTest(function* peeksWithoutMigrating() {
    const { join } = yield* Path.Path;

    const { dir, withPlatform } = yield* fresh((d) => ({
      DIRECTORATE_SETTINGS: join(d, "directorate.json"),
    }));

    const at = join(dir, "directorate.json");
    const legacy = '{"mode":"full","auto":false}\n';
    yield* writeText(at, legacy);

    yield* withPlatform(
      SettingsStore.use((store) =>
        Effect.gen(function* inspect() {
          const seen = yield* store.peek(dir);
          assert.equal(seen.effective.mode, "deep-audit");
          assert.equal(seen.effective.auto, false);
          assert.equal(yield* readText(at), legacy);

          const standalone = '{"auto":false}\n';
          yield* writeText(at, standalone);
          yield* store.upgrade("global", dir);
          assert.equal(yield* readText(at), standalone);
        })
      )
    );
  })
);
