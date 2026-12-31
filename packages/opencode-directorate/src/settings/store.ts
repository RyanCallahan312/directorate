import {
  Predicate,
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
import { replacer, resourcePermits } from "#records/records.ts";
import {
  parseSettingsDocument,
  updateSettingsDocument,
} from "#settings/document.ts";
import {
  expandProject,
  hasFlatSettings,
  isGlobalScope,
  isNewerSettingsVersion,
  isUnset,
  merge,
  normalizeSettings,
  profileSettings,
  sameSettings,
  SETTINGS_VERSION,
  SettingsJson,
  SettingsSchema,
  SettingsVersionSchema,
} from "#settings/file.ts";
import type { Settings, SettingsScope as Scope } from "#settings/file.ts";
import { migrateSettingsJson } from "#settings/migrate.ts";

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
    message: `${what}: ${error.message}${advice !== undefined && advice !== "" ? `. ${advice}` : ""}`,
  });

export class SettingsChanged extends Schema.TaggedError<
  SettingsChanged,
  { readonly brand: unique symbol }
>()("SettingsChanged", { at: Schema.String }) {
  override get message() {
    return `Settings at ${this.at} changed since this dialog opened. Reopen /directorate-configure and reapply your changes.`;
  }
}

const decodeSettings = Schema.decodeUnknownEffect(SettingsSchema, {
  onExcessProperty: "error",
});

const decodeVersion = Schema.decodeUnknownEffect(SettingsVersionSchema);

const encodeSettings = Schema.encodeEffect(SettingsJson);

type SettingsPath = Effect.Effect<string | undefined, SettingsUnavailable>;

const isDefaultFilename = Schema.is(
  Schema.Literals(["directorate.json", "directorate.jsonc"])
);

type InDirectory = (
  directory: string
) => Effect.Effect<string, SettingsUnavailable>;

const settingsInDirectory = (
  fs: FileSystem.FileSystem,
  path: Path.Path
): InDirectory => {
  const exists = (at: string) =>
    fs
      .exists(at)
      .pipe(
        Effect.mapError((e) => settingsUnavailable(`Cannot locate ${at}`, e))
      );

  return Effect.fnUntraced(function* inDirectory(directory) {
    const current = path.join(directory, "directorate.jsonc");
    const legacy = path.join(directory, "directorate.json");

    if (!(yield* exists(legacy))) {
      return current;
    }

    if (yield* exists(current)) {
      return yield* new SettingsUnavailable({
        message: `Both ${legacy} and ${current} exist. Combine the settings into one file.`,
      });
    }

    return legacy;
  });
};

const globalSettingsFile = (
  path: Path.Path,
  inDirectory: InDirectory
): Effect.Effect<SettingsPath, SettingsUnavailable> => {
  const directory = Config.NonEmptyString("OPENCODE_CONFIG_DIR").pipe(
    Config.orElse(() =>
      Config.NonEmptyString("XDG_CONFIG_HOME").pipe(
        Config.map((dir) => path.join(dir, "opencode"))
      )
    ),
    Config.orElse(() =>
      Config.NonEmptyString("HOME").pipe(
        Config.orElse(() => Config.NonEmptyString("USERPROFILE")),
        Config.map((home) => path.join(home, ".config", "opencode"))
      )
    )
  );

  return Config.option(
    Config.NonEmptyString("DIRECTORATE_SETTINGS").pipe(
      Config.map((at): SettingsPath => Effect.succeed(at)),
      Config.orElse(() => directory.pipe(Config.map(inDirectory)))
    )
  ).pipe(
    Effect.map(Option.getOrElse(() => Effect.undefined)),
    Effect.mapError(
      (cause) => new SettingsUnavailable({ cause, message: cause.message })
    )
  );
};

const scopeSettingsFile = (
  path: Path.Path,
  git: typeof GitCommands.Service,
  inDirectory: InDirectory
) =>
  Effect.fn("Settings.file")(function* file(
    scope: Scope,
    directory: string,
    globalFile: string | undefined
  ) {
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

    const configDir = path.join(top, ".opencode");

    const sharesGlobal =
      globalFile !== undefined &&
      globalFile !== "" &&
      path.dirname(globalFile) === configDir &&
      isDefaultFilename(path.basename(globalFile));

    return sharesGlobal ? undefined : yield* inDirectory(configDir);
  });

const invalidFile = (at: string) => (cause: Error) =>
  settingsUnavailable(
    `${at} is not valid Directorate settings`,
    cause,
    "Fix it, or delete it and run /directorate-configure."
  );

/** The settings fields of a file this Directorate can read: valid JSONC without a newer version. */
const readFields = Effect.fnUntraced(function* readFields(
  at: string,
  text: string
) {
  const { version, ...fields } = yield* Effect.try({
    try: () => parseSettingsDocument(text),
    catch: (cause) =>
      invalidFile(at)(
        Predicate.isError(cause) ? cause : new Error(String(cause))
      ),
  });

  if (version !== undefined) {
    const written = yield* decodeVersion(version).pipe(
      Effect.mapError(invalidFile(at))
    );

    if (isNewerSettingsVersion(written)) {
      return yield* new SettingsUnavailable({
        message: `${at} uses settings version ${written}, but this Directorate supports up to ${SETTINGS_VERSION}. Update The Directorate to use it.`,
      });
    }
  }

  return fields;
});

const decodeFile = Effect.fnUntraced(function* decodeFile(
  at: string,
  text: string | undefined
) {
  if (text === undefined) {
    return { settings: SettingsSchema.make({}), legacy: false };
  }

  const fields = yield* readFields(at, text);
  const migrated = migrateSettingsJson(fields);

  const settings = yield* decodeSettings(
    Option.getOrElse(migrated, () => fields)
  ).pipe(Effect.mapError(invalidFile(at)));

  return { settings, legacy: Option.isSome(migrated) };
});

type Permit = Effect.Success<ReturnType<typeof processLock>>;

type Replace = Effect.Success<typeof replacer>;

type Fail = (e: PlatformError) => Effect.Effect<never, SettingsUnavailable>;

/**
 * One owner for each settings file: reads, the pre-V2 migration and saves. Every rewrite runs under
 * the process and disk permits for the file's canonical path, and work that already holds the permit reads
 * through `readHeld`: the permit is not reentrant.
 */
const settingsFile = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  permit: Permit,
  disk: Effect.Success<typeof resourcePermits>,
  replace: Replace
) => {
  /** Runs `body` holding the permit for the canonical path of `at`, however `at` is spelled. */
  const exclusive = Effect.fnUntraced(function* lockSettings<A, E>(
    at: string,
    fail: Fail,
    body: Effect.Effect<A, E>
  ) {
    const target = yield* fs.realPath(at).pipe(
      Effect.catchReason("PlatformError", "NotFound", () =>
        fs
          .realPath(path.dirname(at))
          .pipe(Effect.map((dir) => path.join(dir, path.basename(at))))
      ),
      Effect.catch(fail)
    );

    const key = path.join(
      path.dirname(target),
      isDefaultFilename(path.basename(target))
        ? "directorate.json"
        : path.basename(target)
    );

    return yield* permit.withPermit(
      key,
      disk.wait(key).pipe(
        Effect.mapError((error) =>
          settingsUnavailable(`Cannot lock ${at}`, error)
        ),
        Effect.andThen(body),
        Effect.scoped
      )
    );
  });

  /** Writes `settings` over `current`. A symlinked file is written where it lives, so the link survives. */
  const replaced = Effect.fnUntraced(function* replaced(
    at: string,
    settings: Settings,
    current: string | undefined,
    fail: Fail
  ) {
    if (current !== undefined) {
      yield* readFields(at, current);
    }

    const encoded = `${yield* encodeSettings(settings).pipe(Effect.orDie)}\n`;

    const next =
      current === undefined
        ? encoded
        : yield* Effect.try({
            try: () => updateSettingsDocument(current, encoded),
            catch: (error) =>
              settingsUnavailable(
                `Cannot update ${at}`,
                Predicate.isError(error) ? error : new Error(String(error))
              ),
          });

    const target =
      current === undefined
        ? at
        : yield* fs.realPath(at).pipe(Effect.catch(fail));

    yield* replace(target, next, { prefix: ".directorate-settings-" }).pipe(
      Effect.catch(fail)
    );

    return next;
  });

  const text = (
    at: string,
    fail: Fail = (e) => Effect.fail(settingsUnavailable(`Cannot read ${at}`, e))
  ) =>
    fs.readFileString(at).pipe(
      Effect.catchReason(
        "PlatformError",
        "NotFound",
        () => Effect.undefined,
        (_, error) => fail(error)
      )
    );

  const readHeld = Effect.fnUntraced(function* readHeld(at: string) {
    const current = yield* text(at);
    const { settings, legacy } = yield* decodeFile(at, current);

    if (!legacy) {
      return settings;
    }

    const normalized = normalizeSettings(settings);
    yield* replaced(at, normalized, current, (e) =>
      Effect.fail(settingsUnavailable(`Cannot migrate ${at}`, e))
    );

    return normalized;
  });

  const readOnly = Effect.fn("Settings.readOnly")(function* readOnly(
    at: string
  ) {
    const { settings } = yield* decodeFile(at, yield* text(at));

    return settings;
  });

  const read = Effect.fn("Settings.read")(function* read(at: string) {
    const { settings, legacy } = yield* decodeFile(at, yield* text(at));

    if (!legacy) {
      return settings;
    }

    // Why: legacy text is reread under the permit, so a save that landed meanwhile is not overwritten.
    return yield* exclusive(
      at,
      (e) => Effect.fail(settingsUnavailable(`Cannot migrate ${at}`, e)),
      readHeld(at)
    );
  });

  /**
   * Rewrites a flat file as profiles; an absent, empty or already expanded file is left alone.
   */
  const expand = Effect.fn("Settings.expand")(function* expand(
    at: string,
    expansion: Effect.Effect<(flat: Settings) => Settings, SettingsUnavailable>
  ) {
    const fail = (e: PlatformError) =>
      Effect.fail(settingsUnavailable(`Cannot upgrade ${at}`, e));

    const flat = Effect.gen(function* readFlat() {
      const current = yield* text(at, fail);
      const { settings } = yield* decodeFile(at, current);

      return current === undefined || !hasFlatSettings(settings)
        ? undefined
        : { current, settings };
    });

    if (!(yield* flat)) {
      return;
    }

    // Why: the expansion may read and migrate another settings file, which takes a permit of its own.
    const profiled = yield* expansion;

    yield* exclusive(
      at,
      fail,
      Effect.gen(function* expandHeld() {
        const held = yield* flat;

        if (held) {
          yield* replaced(at, profiled(held.settings), held.current, fail);
        }
      })
    );
  });

  return { exclusive, expand, read, readHeld, readOnly, replaced, text };
};

type SettingsFile = ReturnType<typeof settingsFile>;

type ScopedFile = ReturnType<typeof scopeSettingsFile>;

type ReadSettings = SettingsFile["read"];

const loadSettings = (
  file: ScopedFile,
  read: ReadSettings,
  globalPath: SettingsPath
) =>
  Effect.fn("Settings.load")(function* load(directory: string) {
    const globalFile = yield* globalPath;
    const projectFile = yield* file("project", directory, globalFile);

    const globalFields =
      globalFile !== undefined && globalFile !== ""
        ? { global: globalFile }
        : {};

    const projectFields =
      projectFile !== undefined && projectFile !== ""
        ? { project: projectFile }
        : {};

    const files = {
      ...globalFields,
      ...projectFields,
    };

    const global =
      globalFile !== undefined && globalFile !== ""
        ? yield* read(globalFile)
        : {};

    const project =
      projectFile !== undefined && projectFile !== ""
        ? yield* read(projectFile)
        : {};

    return { effective: merge(global, project), files, global, project };
  });

const planReplacement = (
  file: ScopedFile,
  read: ReadSettings,
  globalPath: SettingsPath,
  inDirectory: InDirectory,
  path: Path.Path
) =>
  Effect.fnUntraced(function* plan(
    scope: Scope,
    directory: string,
    input: Settings
  ) {
    const globalFile = yield* globalPath;

    const at =
      (yield* file(scope, directory, globalFile)) ??
      (yield* new SettingsUnavailable({
        message: `No project settings here: ${globalFile} is the global file. Write the global scope, or configure from a project.`,
      }));

    const normalized = normalizeSettings(input);
    const removed = isUnset(normalized);

    const other = isGlobalScope(scope)
      ? yield* file("project", directory, globalFile)
      : globalFile;

    const unchanged =
      other !== undefined && other !== "" ? yield* read(other) : {};

    const settings = removed
      ? {}
      : profileSettings(normalized, isGlobalScope(scope) ? {} : unchanged);

    const effective = isGlobalScope(scope)
      ? merge(settings, unchanged)
      : merge(unchanged, settings);

    return {
      result: { effective, path: at, removed, settings },
      selectedPath: isGlobalScope(scope)
        ? globalPath
        : inDirectory(path.dirname(at)),
    };
  });

const writeSettings = (
  plan: ReturnType<typeof planReplacement>,
  fs: FileSystem.FileSystem,
  path: Path.Path,
  { exclusive, readHeld, replaced, text }: SettingsFile
) =>
  Effect.fn("Settings.write")(function* write(
    scope: Scope,
    directory: string,
    input: Settings,
    previous?: Settings
  ) {
    const { result, selectedPath } = yield* plan(scope, directory, input);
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
        // Why: a competing save may have removed the legacy file while this save waited.
        if ((yield* selectedPath) !== at) {
          return yield* new SettingsChanged({ at });
        }

        if (previous && !sameSettings(previous, yield* readHeld(at))) {
          return yield* new SettingsChanged({ at });
        }

        if (removed) {
          return yield* fs.remove(at, { force: true }).pipe(Effect.catch(fail));
        }

        yield* replaced(at, settings, yield* text(at, fail), fail);

        return yield* Effect.undefined;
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

  const inDirectory = settingsInDirectory(fs, path);
  const globalFile = yield* globalSettingsFile(path, inDirectory);
  const scopedFile = scopeSettingsFile(path, git, inDirectory);

  const file = (scope: Scope, directory: string) =>
    globalFile.pipe(
      Effect.flatMap((global) => scopedFile(scope, directory, global))
    );

  const files = settingsFile(fs, path, saving, yield* resourcePermits, replace);
  const load = loadSettings(scopedFile, files.read, globalFile);
  const peek = loadSettings(scopedFile, files.readOnly, globalFile);

  const write = writeSettings(
    planReplacement(scopedFile, files.read, globalFile, inDirectory, path),
    fs,
    path,
    files
  );

  const upgrade = Effect.fn("Settings.upgrade")(function* upgrade(
    scope: Scope,
    directory: string
  ) {
    const global = yield* globalFile;

    const at = isGlobalScope(scope)
      ? global
      : yield* scopedFile(scope, directory, global);

    if (at === undefined || at === "") {
      return;
    }

    const inherited =
      global === undefined || global === ""
        ? Effect.succeed(SettingsSchema.make({}))
        : files.read(global);

    yield* files.expand(
      at,
      isGlobalScope(scope)
        ? Effect.succeed((flat) => profileSettings(flat))
        : inherited.pipe(
            Effect.map((base) => (flat: Settings) => expandProject(flat, base))
          )
    );
  });

  return { file, load, peek, upgrade, write };
});

export class SettingsStore extends Context.Service<
  SettingsStore,
  Effect.Success<typeof make>
>()("directorate/Settings") {
  static readonly make = make;
  static readonly layer = Layer.effect(this, this.make);
}
