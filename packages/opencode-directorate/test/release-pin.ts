/** Released layout used by wire and hot-overlap adapters, not by changed-test selection. */
export const releasePin = {
  compatibility: {
    downgrade: true,
    export: true,
    hotOverlap: true,
    upgrade: true,
  },
  opencode: "2.4.4",
  ref: "refs/tags/v0.2.2",
} as const;
