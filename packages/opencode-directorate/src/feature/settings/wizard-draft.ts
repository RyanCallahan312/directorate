import { Schema } from "effect";

import {
  DEFAULT_BUDGET,
  DEFAULT_MODE,
  DEFAULT_REVIEW_SCOPE,
  PANEL_BUDGET_FACTOR,
} from "../../workflow/review/request.ts";
import type { Mode } from "../../workflow/review/request.ts";
import { DEFAULT_PANEL, seatRef } from "../dispatch/seat.ts";
import { isProjectScope, normalizeSettings, sameSettings } from "./file.ts";
import type { Settings, SettingsScope } from "./file.ts";
import type { SettingsView, WriteInput } from "./rpc.ts";
import type { Backend, Dialogs } from "./wizard-ports.ts";

/** The panel's choices. */
const PanelChoiceSchema = Schema.Literals(["on", "off", "unset"]);

export type PanelChoice = typeof PanelChoiceSchema.Type;

export const isPanelOn = Schema.is(PanelChoiceSchema.pick(["on"]));

/** How a key that is not set reads, in its editor and in the menu: what it falls back to. */
export const unset = (fallback: string) => `unset: ${fallback}`;

export const scopeFallback = (base: Settings) =>
  base.default_scope ?? DEFAULT_REVIEW_SCOPE;

export const modeFallback = (base: Settings) => base.mode ?? DEFAULT_MODE;

export const panelFallback = (base: Settings) =>
  base.panel?.enabled ? "on" : "off";

export const budgetOf = (s: Settings, m: Mode) => s.budget_minutes?.[m];

export const budgetFallback = (base: Settings, m: Mode) =>
  budgetOf(base, m) ??
  `${DEFAULT_BUDGET[m]}, ×${PANEL_BUDGET_FACTOR} for panels`;

export const seatsFallback = (base: Settings) =>
  (base.panel?.models ?? []).map(seatRef).join(", ") ||
  DEFAULT_PANEL.join(", ");

export const lensesOff = (base: Settings, s: Settings) =>
  s.lenses?.disabled ?? base.lenses?.disabled ?? [];

export const panelState = (enabled: boolean | undefined): PanelChoice => {
  if (enabled === undefined) {
    return "unset";
  }

  return enabled ? "on" : "off";
};

export const panelDescription = (base: Settings, draft: Settings): string => {
  if (draft.panel?.enabled === undefined) {
    return unset(panelFallback(base));
  }

  return draft.panel.enabled ? "on" : "off";
};

/**
 * The walk's context: the dialogs, the settings RPC, both files as read, the scope being edited, and what its unset keys
 * fall back to: the global file under a project's, then Directorate defaults.
 */
export const flowContext = (
  dialog: Dialogs,
  directorate: Backend,
  now: SettingsView,
  scope: SettingsScope
) => ({
  base: isProjectScope(scope) ? now.global : {},
  dialog,
  directorate,
  now,
  scope,
});

export type FlowContext = ReturnType<typeof flowContext>;

/** The settings menu's items, in menu order. */
const MenuItemSchema = Schema.Literals([
  "review-scope",
  "mode",
  "panel",
  "seats",
  "budgets",
  "lenses",
  "clear",
  "save",
]);

export type MenuItem = typeof MenuItemSchema.Type;

export const isSave = Schema.is(MenuItemSchema.pick(["save"]));

export class SettingsDraft {
  readonly snapshot: SettingsView;
  readonly scope: SettingsScope;
  readonly settings: Settings;
  readonly focus: MenuItem | undefined;

  constructor(
    snapshot: SettingsView,
    scope: SettingsScope,
    settings: Settings = normalizeSettings(snapshot[scope]),
    focus?: MenuItem
  ) {
    this.snapshot = snapshot;
    this.scope = scope;
    this.settings = settings;
    this.focus = focus;
  }

  get hasChanges() {
    return !sameSettings(this.settings, this.snapshot[this.scope]);
  }

  get saveInput(): Required<WriteInput> {
    return {
      previous: this.snapshot[this.scope],
      scope: this.scope,
      settings: this.settings,
    };
  }

  staged(settings: Settings, focus: MenuItem) {
    return new SettingsDraft(this.snapshot, this.scope, settings, focus);
  }

  reloaded(snapshot: SettingsView) {
    return new SettingsDraft(snapshot, this.scope, undefined, this.focus);
  }
}
