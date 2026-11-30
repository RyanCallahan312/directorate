import { Schema } from "effect";

import {
  DEFAULT_MODE,
  ModeSchema,
  ReviewScopeSchema,
} from "../../workflow/review/request.ts";
import { BudgetMinutesSchema } from "../../workflow/review/window.ts";
import { DEFAULT_PANEL, SeatSpecSchema, seatRef } from "../dispatch/seat.ts";
import { LensSchema } from "../ledger/entry.ts";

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

/** directorate.json. Every key is optional; an absent key falls through to the global file, then to Directorate defaults. */
export const SettingsSchema = Schema.Struct({
  budget_minutes: Schema.optionalKey(
    Schema.Struct({
      "code-quality": Schema.optionalKey(BudgetMinutesSchema),
      default: Schema.optionalKey(BudgetMinutesSchema),
      full: Schema.optionalKey(BudgetMinutesSchema),
    }).annotate({
      description: "Time budget per mode, used as-is (panel reviews too).",
    })
  ),
  default_scope: Schema.optionalKey(
    ReviewScopeSchema.annotate({
      description: "Review scope when the request names no scope or target.",
    })
  ),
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
});

export type Settings = typeof SettingsSchema.Type;

const configuredBudgets = (budget: Settings["budget_minutes"]) => {
  const kept = {
    ...(budget?.["code-quality"] !== undefined && {
      "code-quality": budget["code-quality"],
    }),
    ...(budget?.default !== undefined && { default: budget.default }),
    ...(budget?.full !== undefined && { full: budget.full }),
  };

  return Object.keys(kept).length ? kept : undefined;
};

const configuredPanel = (panel: Settings["panel"]) => {
  const kept = {
    ...(panel?.enabled !== undefined && { enabled: panel.enabled }),
    ...(panel?.models?.length && { models: panel.models }),
  };

  return Object.keys(kept).length ? kept : undefined;
};

export const normalizeSettings = (settings: Settings): Settings => {
  const budgets = configuredBudgets(settings.budget_minutes);
  const panel = configuredPanel(settings.panel);

  return {
    ...(budgets && { budget_minutes: budgets }),
    ...(settings.default_scope && { default_scope: settings.default_scope }),
    ...(settings.lenses?.disabled !== undefined && {
      lenses: { disabled: settings.lenses.disabled },
    }),
    ...(settings.mode && { mode: settings.mode }),
    ...(panel && { panel }),
  };
};

export const isUnset = (s: Settings) =>
  Object.keys(normalizeSettings(s)).length === 0;

const settingsEquivalent = Schema.toEquivalence(SettingsSchema);

export const sameSettings = (a: Settings, b: Settings) =>
  settingsEquivalent(normalizeSettings(a), normalizeSettings(b));

export const SettingsJson = Schema.fromJsonString(SettingsSchema, { space: 2 });

export const merge = (global: Settings, project: Settings): Settings => ({
  ...global,
  ...project,
  ...((global.budget_minutes || project.budget_minutes) && {
    budget_minutes: { ...global.budget_minutes, ...project.budget_minutes },
  }),
  ...((global.lenses || project.lenses) && {
    lenses: { ...global.lenses, ...project.lenses },
  }),
  ...((global.panel || project.panel) && {
    panel: { ...global.panel, ...project.panel },
  }),
});

const RequestedSchema = Schema.Struct({
  budgetMinutes: Schema.optional(Schema.Finite),
  mode: Schema.optional(ModeSchema),
  panel: Schema.optional(Schema.Boolean),
  panelModels: Schema.optional(Schema.Array(Schema.String)),
});

export const resolve = (s: Settings, input: typeof RequestedSchema.Type) => {
  const mode = input.mode ?? s.mode ?? DEFAULT_MODE;

  const configuredPanelModels =
    (input.panel ?? s.panel?.enabled)
      ? (s.panel?.models?.map(seatRef) ?? DEFAULT_PANEL)
      : undefined;

  const requestedPanelModels = input.panelModels?.length
    ? input.panelModels
    : undefined;

  return {
    budgetMinutes: input.budgetMinutes ?? s.budget_minutes?.[mode],
    lensesOff: s.lenses?.disabled?.length ? s.lenses.disabled : undefined,
    mode,
    panel: requestedPanelModels ?? configuredPanelModels,
  };
};

export const describe = (settings: Settings) => {
  const s = normalizeSettings(settings);

  const parts = [
    s.mode && `mode ${s.mode}`,
    s.default_scope && `scope ${s.default_scope}`,
    s.panel?.enabled !== undefined && `panel ${s.panel.enabled ? "on" : "off"}`,
    s.panel?.models && `panel models ${s.panel.models.map(seatRef).join(", ")}`,
    s.budget_minutes &&
      `budgets ${Object.entries(s.budget_minutes)
        .map(([m, n]) => `${m} ${n} min`)
        .join(", ")}`,
    s.lenses?.disabled?.length && `lenses off ${s.lenses.disabled.join(", ")}`,
  ].filter(Boolean);

  return parts.length ? parts.join(" · ") : undefined;
};
