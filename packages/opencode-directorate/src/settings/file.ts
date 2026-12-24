import { Schema } from "effect";

import { DEFAULT_PANEL, SeatSpecSchema, seatRef } from "#dispatch/seat.ts";
import { LensSchema } from "#ledger/entry.ts";
import {
  DEFAULT_MODE,
  ModeSchema,
  isReviewScope,
  isScopeName,
  ScopeSelectorSchema,
  supportsUntracked,
  ReviewScopeSchema,
} from "#review/request.ts";
import { BudgetMinutesSchema } from "#review/window.ts";
import { RepoPath, RepoScope } from "#seal/repo-path.ts";

export const SettingsScopeSchema = Schema.Literals(["global", "project"]);

export type SettingsScope = typeof SettingsScopeSchema.Type;

export const isGlobalScope = Schema.is(SettingsScopeSchema.pick(["global"]));

export const isProjectScope = Schema.is(SettingsScopeSchema.pick(["project"]));

export const SettingsFailureSchema = Schema.Literals([
  "changed",
  "busy",
  "invalid",
  "unavailable",
]);

export const isSettingsChanged = Schema.is(
  SettingsFailureSchema.pick(["changed"])
);

const reserved = Schema.is(Schema.Literal("unset"));

const NamedScopeSchema = Schema.Struct({
  scope: ReviewScopeSchema,
  paths: Schema.optionalKey(Schema.Array(RepoScope)),
  exclude: Schema.optionalKey(Schema.Array(RepoPath)),
  includeUntracked: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter(
    (s) =>
      s.includeUntracked === undefined ||
      supportsUntracked(s.scope) ||
      "Only working-tree scopes accept includeUntracked."
  )
);

const ScopesSchema = Schema.Record(Schema.String, NamedScopeSchema).check(
  Schema.makeFilter(
    (scopes) =>
      Object.keys(scopes).every(
        (name) => isScopeName(name) && !isReviewScope(name) && !reserved(name)
      ) || "Use distinct lowercase scope names; built-in names are reserved."
  )
);

export const SettingsSchema = Schema.Struct({
  budget_minutes: Schema.optionalKey(
    Schema.Struct({
      "deep-audit": Schema.optionalKey(BudgetMinutesSchema),
      iterate: Schema.optionalKey(BudgetMinutesSchema),
      standard: Schema.optionalKey(BudgetMinutesSchema),
    }).annotate({
      description: "Time budget per mode, used as-is (panel reviews too).",
    })
  ),
  default_scope: Schema.optionalKey(
    ScopeSelectorSchema.annotate({
      description: "Review scope when the request names no scope or target.",
    })
  ),
  scopes: Schema.optionalKey(ScopesSchema),
  lenses: Schema.optionalKey(
    Schema.Struct({
      disabled: Schema.optionalKey(
        Schema.Array(LensSchema).annotate({
          description: "Lenses reviews skip; entries under them are rejected.",
        })
      ),
    })
  ),
  mode: Schema.optionalKey(
    ModeSchema.annotate({
      description: "Review mode when the request names none.",
    })
  ),
  panel: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(
        Schema.Boolean.annotate({
          description:
            "Run a panel review unless the request asks for a single model.",
        })
      ),
      models: Schema.optionalKey(
        Schema.Array(SeatSpecSchema)
          .check(Schema.isMinLength(1))
          .annotate({ description: "The panel's seats, in order." })
      ),
    })
  ),
}).check(
  Schema.makeFilter(
    (s) =>
      !(s.default_scope !== undefined && s.default_scope !== "") ||
      isReviewScope(s.default_scope) ||
      Object.hasOwn(s.scopes ?? {}, s.default_scope) ||
      "Define the named default scope in this settings file."
  )
);

export type Settings = typeof SettingsSchema.Type;

const configuredBudgets = (budget: Settings["budget_minutes"]) => {
  const deepAuditFields =
    budget?.["deep-audit"] === undefined
      ? {}
      : {
          "deep-audit": budget["deep-audit"],
        };

  const iterateFields =
    budget?.iterate === undefined ? {} : { iterate: budget.iterate };

  const standardFields =
    budget?.standard === undefined ? {} : { standard: budget.standard };

  const kept = {
    ...deepAuditFields,
    ...iterateFields,
    ...standardFields,
  };

  return Object.keys(kept).length ? kept : undefined;
};

const configuredPanel = (panel: Settings["panel"]) => {
  const enabledFields =
    panel?.enabled === undefined ? {} : { enabled: panel.enabled };

  const modelsFields =
    panel?.models !== undefined && panel.models.length > 0
      ? { models: panel.models }
      : {};

  const kept = {
    ...enabledFields,
    ...modelsFields,
  };

  return Object.keys(kept).length ? kept : undefined;
};

export const normalizeSettings = (settings: Settings): Settings => {
  const budgets = configuredBudgets(settings.budget_minutes);
  const panel = configuredPanel(settings.panel);

  const scopesFields =
    settings.scopes && Object.keys(settings.scopes).length
      ? { scopes: settings.scopes }
      : {};

  const budgetFields = budgets ? { budget_minutes: budgets } : {};

  const defaultScopeFields =
    settings.default_scope !== undefined && settings.default_scope !== ""
      ? {
          default_scope: settings.default_scope,
        }
      : {};

  const lensesFields =
    settings.lenses?.disabled === undefined
      ? {}
      : {
          lenses: { disabled: settings.lenses.disabled },
        };

  const modeFields = settings.mode ? { mode: settings.mode } : {};
  const panelFields = panel ? { panel } : {};

  return {
    ...scopesFields,
    ...budgetFields,
    ...defaultScopeFields,
    ...lensesFields,
    ...modeFields,
    ...panelFields,
  };
};

export const isUnset = (s: Settings) =>
  Object.keys(normalizeSettings(s)).length === 0;

const settingsEquivalent = Schema.toEquivalence(SettingsSchema);

export const sameSettings = (a: Settings, b: Settings) =>
  settingsEquivalent(normalizeSettings(a), normalizeSettings(b));

export const SettingsJson = Schema.fromJsonString(SettingsSchema, { space: 2 });

export const merge = (global: Settings, project: Settings): Settings => {
  const mergedScopes =
    (global.scopes ?? project.scopes)
      ? {
          scopes: { ...global.scopes, ...project.scopes },
        }
      : {};

  const mergedBudgets =
    (global.budget_minutes ?? project.budget_minutes)
      ? {
          budget_minutes: {
            ...global.budget_minutes,
            ...project.budget_minutes,
          },
        }
      : {};

  const mergedLenses =
    (global.lenses ?? project.lenses)
      ? {
          lenses: { ...global.lenses, ...project.lenses },
        }
      : {};

  const mergedPanel =
    (global.panel ?? project.panel)
      ? {
          panel: { ...global.panel, ...project.panel },
        }
      : {};

  return {
    ...global,
    ...project,
    ...mergedScopes,
    ...mergedBudgets,
    ...mergedLenses,
    ...mergedPanel,
  };
};

const RequestedSchema = Schema.Struct({
  budgetMinutes: Schema.optional(Schema.Finite),
  mode: Schema.optional(ModeSchema),
  panel: Schema.optional(Schema.Boolean),
  panelModels: Schema.optional(Schema.Array(Schema.String)),
});

export const resolve = (s: Settings, input: typeof RequestedSchema.Type) => {
  const mode = input.mode ?? s.mode ?? DEFAULT_MODE;

  const configuredPanelModels =
    (input.panel ?? s.panel?.enabled === true)
      ? (s.panel?.models?.map(seatRef) ?? DEFAULT_PANEL)
      : undefined;

  const requestedPanelModels =
    input.panelModels !== undefined && input.panelModels.length > 0
      ? input.panelModels
      : undefined;

  return {
    budgetMinutes: input.budgetMinutes ?? s.budget_minutes?.[mode],
    lensesOff:
      s.lenses?.disabled !== undefined && s.lenses.disabled.length > 0
        ? s.lenses.disabled
        : undefined,
    mode,
    panel: requestedPanelModels ?? configuredPanelModels,
  };
};

export const describe = (settings: Settings) => {
  const s = normalizeSettings(settings);

  const parts = [
    s.scopes && `named scopes: ${Object.keys(s.scopes).join(", ")}`,
    s.mode && `mode ${s.mode}`,
    s.default_scope !== undefined &&
      s.default_scope !== "" &&
      `scope ${s.default_scope}`,
    s.panel?.enabled !== undefined && `panel ${s.panel.enabled ? "on" : "off"}`,
    s.panel?.models && `panel models ${s.panel.models.map(seatRef).join(", ")}`,
    s.budget_minutes &&
      `budgets ${Object.entries(s.budget_minutes)
        .map(([m, n]) => `${m} ${n} min`)
        .join(", ")}`,
    s.lenses?.disabled !== undefined &&
      s.lenses.disabled.length > 0 &&
      `lenses off ${s.lenses.disabled.join(", ")}`,
  ].filter(Boolean);

  return parts.length ? parts.join(" · ") : undefined;
};
