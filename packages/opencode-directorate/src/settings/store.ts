import {
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
} from "effect";
import type { PlatformError } from "effect/PlatformError";

import { GitCommands, processLock } from "#platform/platform.ts";
import { replacer } from "#records/records.ts";
import {
  isGlobalScope,
  isUnset,
  merge,
  normalizeSettings,
  sameSettings,
  SettingsJson,
} from "#settings/file.ts";
import type { Settings, SettingsScope as Scope } from "#settings/file.ts";
import { migrateSettingsText } from "#settings/migrate.ts";

export class SettingsUnavailable extends Schema.TaggedError<
  SettingsUnavailable,
  { readonly brand: unique symbol }
>()("SettingsUnavailable", {
  cause: Schema.optionalKey(Schema.Defect()),
  message: Schema.String,
}) {}

export const settingsUnavailable = (
  what: string,
  error: Error,
  advice?: string
) =>
  new SettingsUnavailable({
    cause: error,
    message: `${what}: ${error.message}${advice ? `. ${advice}` : ""}`,
  });

export class SettingsChanged extends Schema.TaggedError<
  SettingsChanged,
  { readonly brand: unique symbol }
>()("SettingsChanged", { at: Schema.String }) {
  override get message() {
    return `Settings at ${this.at} changed since this dialog opened. Reopen /directorate-configure and reapply your changes.`;
  }
}

const decodeSettings = Schema.decodeEffect(SettingsJson);
const STRICT = { onExcessProperty: "error" } as const;

const globalSettingsFile = Effect.fnUntraced(function* globalSettingsFile(
  path: Path.Path
) {
  const inDir = (dir: string) => path.join(dir, "directorate.json");

  return Option.getOrUndefined(
    yield* Config.option(
      Config.NonEmptyString("DIRECTORATE_SETTINGS").pipe(
        Config.orElse(() =>
          Config.NonEmptyString("OPENCODE_CONFIG_DIR").pipe(Config.map(inDir))
        ),
        Config.orElse(() =>
          Config.NonEmptyString("XDG_CONFIG_HOME").pipe(
            Config.map((dir) => inDir(path.join(dir, "opencode")))
          )
        ),
        Config.orElse(() =>
          Config.NonEmptyString("HOME").pipe(
            Config.orElse(() => Config.NonEmptyString("USERPROFILE")),
            Config.map((home) => inDir(path.join(home, ".config", "opencode")))
          )
        )
      )
    ).pipe(
      Effect.mapError(
        (cause) => new SettingsUnavailable({ cause, message: cause.message })
      )
    )
  );
});

const scopeSettingsFile = (
  path: Path.Path,
  git: typeof GitCommands.Service,
  globalFile: string | undefined
) =>
  Effect.fn("Settings.file")(function* file(scope: Scope, directory: string) {
    if (isGlobalScope(scope)) {
      return (
        globalFile ??
        (yield* new SettingsUnavailable({
          message:
            "No global settings file: none of DIRECTORATE_SETTINGS, OPENCODE_CONFIG_DIR, XDG_CONFIG_HOME, HOME, or USERPROFILE is set.",
        }))
      );
    }

    const top = Option.getOrElse(
      yield* git
        .rootOption(directory)
        .pipe(
          Effect.mapError((error) =>
            settingsUnavailable(
              `Cannot find the repository of ${directory}`,
              error
            )
          )
        ),
      () => directory
    );

    const at = path.join(top, ".opencode", "directorate.json");

    return at === globalFile ? undefined : at;
  });

const decodeFile = (at: string, text: string | undefined) =>
  text === undefined
    ? Effect.succeed<Settings>({})
    : decodeSettings(text, STRICT).pipe(
        Effect.mapError((cause) =>
          settingsUnavailable(
            `${at} is not valid Directorate settings`,
            cause,
            "Fix it, or delete it and run /directorate-configure."
          )
        )
      );

type Permit = Effect.Success<ReturnType<typeof processLock>>;

type Replace = Effect.Success<typeof replacer>;

type Fail = (e: PlatformError) => Effect.Effect<never, SettingsUnavailable>;

/**
 * One owner for each settings file: reads, the pre-V2 migration and saves. Every rewrite runs under
 * the process-wide permit for the file's canonical path, and work that already holds the permit reads
 * through `readHeld`: the permit is not reentrant.
 */
const settingsFile = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  permit: Permit,
  replace: Replace
) => {
  /** Runs `body` holding the permit for the canonical path of `at`, however `at` is spelled. */
  const exclusive = <A, E, R>(
    at: string,
    fail: Fail,
    body: Effect.Effect<A, E, R>
  ) =>
    fs.realPath(path.dirname(at)).pipe(
      Effect.catch(fail),
      Effect.flatMap((dir) =>
        permit.withPermit(path.join(dir, path.basename(at)), body)
      )
    );

  const replaced = Effect.fnUntraced(function* replaced(
    at: string,
    settings: Settings,
    fail: Fail
  ) {
    const next = `${yield* Schema.encodeEffect(SettingsJson)(settings).pipe(
      Effect.orDie
    )}\n`;

    yield* replace(at, next, { prefix: ".directorate-settings-" }).pipe(
      Effect.catch(fail)
    );

    return next;
  });

  const text = (at: string) =>
    fs.readFileString(at).pipe(
      Effect.catchReason(
        "PlatformError",
        "NotFound",
        () => Effect.undefined,
        (_, error) =>
          Effect.fail(settingsUnavailable(`Cannot read ${at}`, error))
      )
    );

  /**
   * Rewrites pre-V2 text in place and returns the text to decode. The caller holds the permit. A file
   * that does not decode after migration is left as it was.
   */
  const migrated = Effect.fnUntraced(function* migrated(
    at: string,
    current: string
  ) {
    const value = migrateSettingsText(current);

    if (Option.isNone(value)) {
      return current;
    }

    const settings = yield* decodeSettings(value.value, STRICT).pipe(
      Effect.option
    );

    if (Option.isNone(settings)) {
      return current;
    }

    return yield* replaced(at, normalizeSettings(settings.value), (e) =>
      Effect.fail(settingsUnavailable(`Cannot migrate ${at}`, e))
    );
  });

  /** Reads, migrates and decodes the file, for a caller that already holds its permit. */
  const readHeld = Effect.fnUntraced(function* readHeld(at: string) {
    const current = yield* text(at);

    return yield* decodeFile(
      at,
      current === undefined ? undefined : yield* migrated(at, current)
    );
  });

  const read = Effect.fn("Settings.read")(function* read(at: string) {
    const current = yield* text(at);

    if (current === undefined || Option.isNone(migrateSettingsText(current))) {
      return yield* decodeFile(at, current);
    }

    // Why: legacy text is reread under the permit, so a save that landed meanwhile is not overwritten.
    return yield* exclusive(
      at,
      (e) => Effect.fail(settingsUnavailable(`Cannot migrate ${at}`, e)),
      readHeld(at)
    );
  });

  return { exclusive, read, readHeld, replaced };
};

type SettingsFile = ReturnType<typeof settingsFile>;

type ScopedFile = ReturnType<typeof scopeSettingsFile>;

type ReadSettings = SettingsFile["read"];

const loadSettings = (
  file: ScopedFile,
  read: ReadSettings,
  globalFile: string | undefined
) =>
  Effect.fn("Settings.load")(function* load(directory: string) {
    const projectFile = yield* file("project", directory);

    const files = {
      ...(globalFile && { global: globalFile }),
      ...(projectFile && { project: projectFile }),
    };

    const global = globalFile ? yield* read(globalFile) : {};
    const project = projectFile ? yield* read(projectFile) : {};

    return { effective: merge(global, project), files, global, project };
  });

const planReplacement = (
  file: ScopedFile,
  read: ReadSettings,
  globalFile: string | undefined
) =>
  Effect.fnUntraced(function* plan(
    scope: Scope,
    directory: string,
    input: Settings
  ) {
    const at =
      (yield* file(scope, directory)) ??
      (yield* new SettingsUnavailable({
        message: `No project settings here: ${globalFile} is the global file. Write the global scope, or configure from a project.`,
      }));

    const settings = normalizeSettings(input);
    const removed = isUnset(settings);

    const other = isGlobalScope(scope)
      ? yield* file("project", directory)
      : globalFile;

    const unchanged = other ? yield* read(other) : {};

    const effective = isGlobalScope(scope)
      ? merge(settings, unchanged)
      : merge(unchanged, settings);

    return { effective, path: at, removed, settings };
  });

const writeSettings = (
  plan: ReturnType<typeof planReplacement>,
  fs: FileSystem.FileSystem,
  path: Path.Path,
  { exclusive, readHeld, replaced }: SettingsFile
) =>
  Effect.fn("Settings.write")(function* write(
    scope: Scope,
    directory: string,
    input: Settings,
    previous?: Settings
  ) {
    const result = yield* plan(scope, directory, input);
    const { path: at, removed, settings } = result;

    const fail = (e: PlatformError) =>
      Effect.fail(settingsUnavailable(`Cannot write ${at}`, e));

    if (removed && !(yield* fs.exists(at).pipe(Effect.catch(fail)))) {
      return result;
    }

    yield* fs
      .makeDirectory(path.dirname(at), { recursive: true })
      .pipe(Effect.catch(fail));

    yield* exclusive(
      at,
      fail,
      Effect.gen(function* replaceFile() {
        if (previous && !sameSettings(previous, yield* readHeld(at))) {
          return yield* new SettingsChanged({ at });
        }

        if (removed) {
          return yield* fs.remove(at, { force: true }).pipe(Effect.catch(fail));
        }

        yield* replaced(at, settings, fail);
      })
    );

    return result;
  });

const make = Effect.gen(function* make() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitCommands;
  const replace = yield* replacer;
  const saving = yield* processLock("settings");

  const globalFile = yield* globalSettingsFile(path);
  const file = scopeSettingsFile(path, git, globalFile);
  const files = settingsFile(fs, path, saving, replace);
  const load = loadSettings(file, files.read, globalFile);

  const write = writeSettings(
    planReplacement(file, files.read, globalFile),
    fs,
    path,
    files
  );

  return { file, load, write };
});

export class SettingsStore extends Context.Service<
  SettingsStore,
  Effect.Success<typeof make>
>()("directorate/Settings") {
  static readonly layer = Layer.effect(SettingsStore, make);
}
