import { Option, Schema } from "effect";

import { isLegacyMode, migratedMode } from "#review/request.ts";

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json);

type JsonRecord = typeof JsonRecordSchema.Type;

const asRecord = Schema.decodeUnknownOption(JsonRecordSchema);

const parseLegacySettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(JsonRecordSchema)
);

const migratedBudgets = (budgets: JsonRecord): JsonRecord => {
  const {
    "code-quality": codeQuality,
    default: legacyStandard,
    full,
    ...current
  } = budgets;

  const standard = current["standard"] ?? legacyStandard ?? codeQuality;
  const deepAudit = current["deep-audit"] ?? full;

  return {
    ...current,
    ...(standard !== undefined && { standard }),
    ...(deepAudit !== undefined && { "deep-audit": deepAudit }),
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
  parseLegacySettings(text).pipe(
    Option.flatMap(migrateSettingsJson),
    Option.map((value) => JSON.stringify(value))
  );
