// The environment a test's plugin activation reads, all of it under one temporary directory.
import path from "node:path";

/**
 * The state root, the settings file, and a home, XDG directories, and OpenCode config directory of the test's own, so
 * no test reads or writes the developer's real ones (their settings, state root, or server lease).
 */
export const isolatedEnv = (root: string, settings: string) => ({
  DIRECTORATE_SETTINGS: settings,
  DIRECTORATE_STATE_DIR: root,
  HOME: path.join(root, "home"),
  OPENCODE_CONFIG_DIR: path.join(root, "home", ".opencode"),
  USERPROFILE: path.join(root, "home"),
  XDG_CONFIG_HOME: path.join(root, "home", ".config"),
  // Beside the home a test empties after it runs, so the default root's server lease stays while it is held.
  XDG_STATE_HOME: path.join(root, "xdg-state"),
});

interface IsolationOptions {
  readonly ambient?: NodeJS.ProcessEnv;
  readonly overrides?: NodeJS.ProcessEnv;
}

const runtime = [
  "LANG",
  "LC_ALL",
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "TERM",
  "TZ",
  "WINDIR",
];

const suiteFlags = new Set([
  "AGENT",
  "CI",
  "DIRECTORATE_BUN_PRELOAD",
  "DIRECTORATE_DISPATCH_SEED",
  "DIRECTORATE_DISPATCH_SHARD",
  "DIRECTORATE_NATIVE_GIT",
  "DIRECTORATE_SCHEDULE_SEED",
  "DIRECTORATE_SHARED_TS_PROJECT",
  "GOMAXPROCS",
  "PATH",
  "SHIP_HANDOFF_REPLAY",
  "SHIP_HANDOFF_RUNS",
  "SHIP_HANDOFF_SEED",
  "TERM",
]);

const explicitExternalPaths = new Set([
  "BUN_INSTALL_CACHE_DIR",
  "DIRECTORATE_GIT_CACHE_DIR",
  "DIRECTORATE_REAL_OPENCODE",
  "DIRECTORATE_TEMPLATE_CACHE_DIR",
]);

const inside = (root: string, name: string, location: string) => {
  const relative = path.relative(root, location);

  if (
    !path.isAbsolute(location) ||
    path.isAbsolute(relative) ||
    relative.split(path.sep)[0] === ".."
  ) {
    throw new Error(
      `${name} must be inside the test root ${root}: ${location}`
    );
  }

  return path.normalize(location);
};

/** Builds a replacement environment for a launcher that owns a fresh scratch directory. */
export const isolatedTestEnv = (
  root: string,
  { ambient = process.env, overrides = {} }: IsolationOptions = {}
) => {
  if (!path.isAbsolute(root)) {
    throw new Error(`The test root must be absolute: ${root}`);
  }

  const env: Record<string, string> = {};

  for (const key of runtime) {
    const value = ambient[key];

    if (value !== undefined) {
      env[key] = value;
    }
  }

  const location = (key: string, fallback: string) =>
    inside(root, key, overrides[key] ?? fallback);

  const home = location("HOME", path.join(root, "home"));
  const state = location("XDG_STATE_HOME", path.join(root, "xdg-state"));
  const temp = location("TMPDIR", root);

  const directories = {
    DIRECTORATE_SETTINGS: location(
      "DIRECTORATE_SETTINGS",
      path.join(root, "directorate.json")
    ),
    DIRECTORATE_STATE_DIR: location(
      "DIRECTORATE_STATE_DIR",
      path.join(root, "state")
    ),
    HOME: home,
    OPENCODE_CONFIG_DIR: location(
      "OPENCODE_CONFIG_DIR",
      path.join(home, ".opencode")
    ),
    TEMP: location("TEMP", temp),
    TMP: location("TMP", temp),
    TMPDIR: temp,
    USERPROFILE: location("USERPROFILE", home),
    XDG_CACHE_HOME: location("XDG_CACHE_HOME", path.join(home, ".cache")),
    XDG_CONFIG_HOME: location("XDG_CONFIG_HOME", path.join(home, ".config")),
    XDG_DATA_HOME: location(
      "XDG_DATA_HOME",
      path.join(home, ".local", "share")
    ),
    XDG_STATE_HOME: state,
  };

  // Lease acquisition covers the configured root and this derived root, even with an override.
  inside(root, "default lease root", path.join(state, "opencode-directorate"));

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined || Object.hasOwn(directories, key)) {
      continue;
    }

    if (explicitExternalPaths.has(key)) {
      if (!path.isAbsolute(value)) {
        throw new Error(`${key} must be an explicit absolute path: ${value}`);
      }
    } else if (!suiteFlags.has(key) && key !== "DIRECTORATE_SYSTEM_TMPDIR") {
      throw new Error(
        `Cannot override ${key} in the isolated test environment`
      );
    }

    env[key] =
      key === "DIRECTORATE_SYSTEM_TMPDIR" ? inside(root, key, value) : value;
  }

  return {
    ...env,
    ...directories,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    NO_COLOR: "1",
  } satisfies Record<string, string>;
};
