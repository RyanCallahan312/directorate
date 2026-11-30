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
