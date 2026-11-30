// Directorate settings: defaults for new reviews, from directorate.json. The store reads both files and replaces one
// scope's file; file.ts says how they merge. One OpenCode server writes settings: saves to one file take turns on a
// permit every activation in the process shares, and a save based on an older read of the file is refused rather than
// written over a newer one.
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

import { Git, processLock } from "../../platform/platform.ts";
import { replacer } from "../../records/records.ts";
import {
  isGlobalScope,
  isUnset,
  merge,
  normalizeSettings,
  sameSettings,
  SettingsJson,
} from "./file.ts";
import type { Settings, SettingsScope as Scope } from "./file.ts";

/** A settings file that cannot be found, read, decoded, or written. */
export class SettingsUnavailable extends Schema.TaggedError<
  SettingsUnavailable,
  { readonly brand: unique symbol }
>()("SettingsUnavailable", {
  cause: Schema.optionalKey(Schema.Defect()),
  message: Schema.String,
}) {}

/** `what` failed because of `error`, which is kept as the cause; `advice` says what to do about it. */
export const settingsUnavailable = (
  what: string,
  error: Error,
  advice?: string
) =>
  new SettingsUnavailable({
    cause: error,
    message: `${what}: ${error.message}${advice ? `. ${advice}` : ""}`,
  });

/** The settings file changed since the dialog that edits it opened. */
export class SettingsChanged extends Schema.TaggedError<
  SettingsChanged,
  { readonly brand: unique symbol }
>()("SettingsChanged", { at: Schema.String }) {
  override get message() {
    return `Settings at ${this.at} changed since this dialog opened. Reopen /directorate-configure and reapply your changes.`;
  }
}

/** A typo in a settings file is an error, not a silently ignored key. */
const decodeSettings = Schema.decodeEffect(SettingsJson);
const STRICT = { onExcessProperty: "error" } as const;

const globalSettingsFile = Effect.fnUntraced(function* globalSettingsFile(
  path: Path.Path
) {
  /**
   * DIRECTORATE_SETTINGS, else directorate.json in OpenCode's global config directory: OPENCODE_CONFIG_DIR, else
   * $XDG_CONFIG_HOME/opencode, else ~/.config/opencode. None without any of them.
   */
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
    )
  );
});

/**
 * The settings file for a scope; a project is its repository's top level, or the directory itself outside Git. When
 * that is the global file (OPENCODE_CONFIG_DIR=~/.opencode, run from home), there is no project file.
 */
const scopeSettingsFile = (
  path: Path.Path,
  git: typeof Git.Service,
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

const readSettings = (fs: FileSystem.FileSystem) =>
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

    return yield* decodeSettings(text, STRICT).pipe(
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

/** Both files and what they add up to. */
const loadSettings = (
  file: ScopedFile,
  read: ReadSettings,
  globalFile: string | undefined
) =>
  Effect.fn("Settings.load")(function* load(directory: string) {
    const projectFile = yield* file("project", directory);

    /** A file is absent when there is none to read or write: no global config directory, or no project file. */
    const files = {
      ...(globalFile && { global: globalFile }),
      ...(projectFile && { project: projectFile }),
    };

    const global = globalFile ? yield* read(globalFile) : {};
    const project = projectFile ? yield* read(projectFile) : {};

    return { effective: merge(global, project), files, global, project };
  });

/** Resolves effective settings before replacing or removing one scope's file. */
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
  permit: Effect.Success<ReturnType<typeof processLock>>,
  replace: Effect.Success<typeof replacer>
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

    // Removing a file that is not there changes nothing: no directory to create, no permit to take.
    if (removed && !(yield* fs.exists(at).pipe(Effect.catch(fail)))) {
      return result;
    }

    yield* fs
      .makeDirectory(path.dirname(at), { recursive: true })
      .pipe(Effect.catch(fail));

    // Two spellings of one file (a symlinked config directory, a relative DIRECTORATE_SETTINGS) share one permit.
    const canonical = path.join(
      yield* fs.realPath(path.dirname(at)).pipe(Effect.catch(fail)),
      path.basename(at)
    );

    yield* permit.withPermit(
      canonical,
      Effect.gen(function* replaceFile() {
        // The edit was based on `previous`: a file changed since (by hand, or another dialog) is not written over.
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
  const git = yield* Git;
  const replace = yield* replacer;
  /**
   * One save at a time per settings file, keyed by its canonical path, across every activation in the process: two
   * Locations, or a reload's old and new activations, save one file in turn.
   */
  const saving = yield* processLock("settings");

  const globalFile = yield* globalSettingsFile(path);
  const file = scopeSettingsFile(path, git, globalFile);
  const read = readSettings(fs);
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
  static readonly layer = Layer.effect(SettingsStore, make.pipe(Effect.orDie));
}
