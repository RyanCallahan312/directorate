interface Replacement {
  readonly title: string;
  readonly verify: () => Promise<void> | void;
}

type PromiseName = "downgrade" | "export" | "hotOverlap" | "upgrade";

type Compatibility = Record<PromiseName, true | Replacement>;

/** Released layout used by wire and hot-overlap adapters, not by changed-test selection. */
export const releasePin = {
  compatibility: {
    downgrade: true,
    export: true,
    hotOverlap: true,
    upgrade: true,
  } satisfies Compatibility,
  opencode: "2.4.4",
  ref: "refs/tags/v0.2.2",
} as const;

/** A dropped promise is replaced by an executable migration, restore, or restart case. */
export const keepsCompatibility = (
  name: PromiseName,
  register: (title: string, verify: Replacement["verify"]) => void
) => {
  const promises: Compatibility = releasePin.compatibility;
  const promise = promises[name];

  if (promise === true) {
    return true;
  }

  register(
    `release compatibility replacement for ${name}: ${promise.title}`,
    promise.verify
  );

  return false;
};
