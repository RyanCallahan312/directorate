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

type Permit = Effect.Success<ReturnType<typeof processLock>>;

type Replace = Effect.Success<typeof replacer>;

/**
 * Rewrites a pre-V2 settings file in place, atomically and under the same per-path permit as saves,
 * and returns the text to decode. A file that does not decode after migration is left as it was.
 */
const migrateLegacy = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  permit: Permit,
  replace: Replace
) =>
  Effect.fnUntraced(function* migrate(at: string, text: string) {
    if (Option.isNone(migrateSettingsText(text))) {
      return text;
    }

    const fail = (e: PlatformError) =>
      Effect.fail(settingsUnavailable(`Cannot migrate ${at}`, e));

    const canonical = path.join(
      yield* fs.realPath(path.dirname(at)).pipe(Effect.catch(fail)),
      path.basename(at)
    );

    return yield* permit.withPermit(
      canonical,
      Effect.gen(function* rewrite() {
        const current = yield* fs.readFileString(at).pipe(Effect.catch(fail));
        const migrated = migrateSettingsText(current);

        if (Option.isNone(migrated)) {
          return current;
        }

        const settings = yield* decodeSettings(migrated.value, STRICT).pipe(
          Effect.option
        );

        if (Option.isNone(settings)) {
          return current;
        }

        const next = `${yield* Schema.encodeEffect(SettingsJson)(
          normalizeSettings(settings.value)
        ).pipe(Effect.orDie)}\n`;

        yield* replace(at, next, { prefix: ".directorate-settings-" }).pipe(
          Effect.catch(fail)
        );

        return next;
      })
    );
  });

const readSettings = (
  fs: FileSystem.FileSystem,
  migrate: ReturnType<typeof migrateLegacy>
) =>
  Effect.fn("Settings.read")(function* read(at: string) {
    const text = yield* fs.readFileString(at).pipe(
      Effect.catchReason(
        "PlatformError",
        "NotFound",
        () => Effect.undefined,
        (_, error) =>
          Effect.fail(settingsUnavailable(`Cannot read ${at}`, error))
      )
    );

    if (text === undefined) {
      return {};
    }

    return yield* decodeSettings(yield* migrate(at, text), STRICT).pipe(
      Effect.mapError((error) =>
        settingsUnavailable(
          `${at} is not valid Directorate settings`,
          error,
          "Fix it, or delete it and run /directorate-configure."
        )
      )
    );
  });

type ScopedFile = ReturnType<typeof scopeSettingsFile>;

type ReadSettings = ReturnType<typeof readSettings>;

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
  read: ReadSettings,
  permit: Permit,
  replace: Replace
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

    const canonical = path.join(
      yield* fs.realPath(path.dirname(at)).pipe(Effect.catch(fail)),
      path.basename(at)
    );

    yield* permit.withPermit(
      canonical,
      Effect.gen(function* replaceFile() {
        if (previous && !sameSettings(previous, yield* read(at))) {
          return yield* new SettingsChanged({ at });
        }

        if (removed) {
          return yield* fs.remove(at, { force: true }).pipe(Effect.catch(fail));
        }

        const text = yield* Schema.encodeEffect(SettingsJson)(settings).pipe(
          Effect.orDie
        );

        yield* replace(at, `${text}\n`, {
          prefix: ".directorate-settings-",
        }).pipe(Effect.catch(fail));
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
  const read = readSettings(fs, migrateLegacy(fs, path, saving, replace));
  const load = loadSettings(file, read, globalFile);

  const write = writeSettings(
    planReplacement(file, read, globalFile),
    fs,
    path,
    read,
    saving,
    replace
  );

  return { file, load, write };
});

export class SettingsStore extends Context.Service<
  SettingsStore,
  Effect.Success<typeof make>
>()("directorate/Settings") {
  static readonly layer = Layer.effect(SettingsStore, make);
}
