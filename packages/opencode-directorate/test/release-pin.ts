interface Replacement {
  readonly title: string;
  readonly verify: () => Promise<void> | void;
}

type PromiseName = "downgrade" | "export" | "hotOverlap" | "upgrade";

type Compatibility = Record<PromiseName, true | Replacement>;

/** Released layout for wire/restart checks and the committed offline host witness. */
export const releasePin = {
  compatibility: {
    downgrade: {
      title:
        "V2 modes are a one-way migration: every released seal and settings input migrates once, idempotently, to a record this revision reads",
      verify: async () => {
        const { verifyOneWayMigration } = await import("./wire/migration.ts");
        verifyOneWayMigration();
      },
    },
    export: {
      title: "a released review exports completely as its migrated V2 record",
      verify: async () => {
        const { verifyMigratedExport } = await import("./wire/migration.ts");
        await verifyMigratedExport();
      },
    },
    hotOverlap: {
      title:
        "upgrade requires restart; prior filed reviews remain readable and exportable",
      verify: async () => {
        const { verifyUpgradeRestart } = await import("./overlap/restart.ts");
        await verifyUpgradeRestart();
      },
    },
    upgrade: true,
  } satisfies Compatibility,
  opencode: "2.5.1",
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
