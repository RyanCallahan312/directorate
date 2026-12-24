import { Option, Schema } from "effect";

import { JsonObjectSchema, parseJsonObject } from "#platform/stored.ts";
import { isLegacyMode, migratedMode } from "#review/request.ts";

type JsonRecord = typeof JsonObjectSchema.Type;

const encodeMigratedSettings = Schema.encodeSync(
  Schema.fromJsonString(JsonObjectSchema)
);

const asRecord = Schema.decodeUnknownOption(JsonObjectSchema);

const migratedBudgets = (budgets: JsonRecord): JsonRecord => {
  const {
    "code-quality": codeQuality,
    default: legacyStandard,
    full,
    ...current
  } = budgets;

  const standard = current["standard"] ?? legacyStandard ?? codeQuality;
  const deepAudit = current["deep-audit"] ?? full;

  const standardFields = standard === undefined ? {} : { standard };

  const deepAuditFields =
    deepAudit === undefined ? {} : { "deep-audit": deepAudit };

  return {
    ...current,
    ...standardFields,
    ...deepAuditFields,
  };
};

/**
 * Rewrites pre-V2 `directorate.json` mode and budget keys: `default` and `code-quality` become
 * `standard`, `full` becomes `deep-audit`. None when the value has nothing to migrate.
 */
export const migrateSettingsJson = (
  value: JsonRecord
): Option.Option<JsonRecord> => {
  const mode = migratedMode(value["mode"]);

  const budgets = asRecord(value["budget_minutes"]).pipe(
    Option.filter((b) => Object.keys(b).some(isLegacyMode)),
    Option.map(migratedBudgets)
  );

  if (Option.isNone(mode) && Option.isNone(budgets)) {
    return Option.none();
  }

  return Option.some({
    ...value,
    ...Option.match(mode, { onNone: () => ({}), onSome: (m) => ({ mode: m }) }),
    ...Option.match(budgets, {
      onNone: () => ({}),
      onSome: (b) => ({ budget_minutes: b }),
    }),
  });
};

/** The migrated settings text, or None when the text is not legacy settings JSON. */
export const migrateSettingsText = (text: string) =>
  parseJsonObject(text).pipe(
    Option.flatMap(migrateSettingsJson),
    Option.map(encodeMigratedSettings)
  );
