import { Schema } from "effect";

import { DEFAULT_MODE } from "#review/request.ts";
import {
  builtInProfile,
  defaultProfile,
  isProjectScope,
  isUnset,
  profileSettings,
  sameSettings,
} from "#settings/file.ts";
import type { Profile, Settings, SettingsScope } from "#settings/file.ts";
import type { SettingsView, WriteInput } from "#settings/rpc.ts";
import type { Backend, Dialogs } from "#settings/wizard-ports.ts";

export const flowContext = (
  dialog: Dialogs,
  directorate: Backend,
  now: SettingsView,
  scope: SettingsScope
) => ({
  dialog,
  directorate,
  now,
  scope,
});

export type FlowContext = ReturnType<typeof flowContext>;

const MenuItemSchema = Schema.Literals([
  "default",
  "select",
  "clone",
  "delete",
  "auto",
  "description",
  "policy",
  "review-scope",
  "panel",
  "seats",
  "budgets",
  "lenses",
  "clear",
  "save",
]);

export type MenuItem = typeof MenuItemSchema.Type;

export const isSave = Schema.is(MenuItemSchema.pick(["save"]));

const initial = (snapshot: SettingsView, scope: SettingsScope) =>
  profileSettings(
    snapshot[scope],
    isProjectScope(scope) ? snapshot.global : {}
  );

export class SettingsDraft {
  readonly snapshot: SettingsView;
  readonly scope: SettingsScope;
  readonly settings: Settings;
  readonly focus: MenuItem | undefined;
  readonly editing: string;

  constructor(
    snapshot: SettingsView,
    scope: SettingsScope,
    settings: Settings,
    focus: MenuItem | undefined,
    editing = defaultProfile(settings)
  ) {
    this.snapshot = snapshot;
    this.scope = scope;
    this.settings = settings;
    this.focus = focus;
    this.editing = editing;
  }

  static fromSnapshot(
    snapshot: SettingsView,
    scope: SettingsScope,
    focus?: MenuItem
  ) {
    return new SettingsDraft(snapshot, scope, initial(snapshot, scope), focus);
  }

  get hasChanges() {
    return isUnset(this.settings)
      ? !isUnset(this.snapshot[this.scope])
      : !sameSettings(this.settings, initial(this.snapshot, this.scope));
  }

  get saveInput(): Required<WriteInput> {
    return {
      previous: this.snapshot[this.scope],
      scope: this.scope,
      settings: this.settings,
    };
  }

  get profile() {
    return (
      this.settings.profiles?.[this.editing] ?? builtInProfile(DEFAULT_MODE)
    );
  }

  staged(settings: Settings, focus: MenuItem, editing = this.editing) {
    return new SettingsDraft(
      this.snapshot,
      this.scope,
      settings,
      focus,
      editing
    );
  }

  updated(profile: Profile, focus: MenuItem, name = this.editing) {
    const settings = profileSettings(this.settings);

    return this.staged(
      { ...settings, profiles: { ...settings.profiles, [name]: profile } },
      focus,
      name
    );
  }

  withAuto(enabled: boolean) {
    const settings = profileSettings(this.settings);
    const base = isProjectScope(this.scope) ? this.snapshot.global : {};

    if (!enabled) {
      return this.staged({ ...settings, auto: false }, "auto");
    }

    if (base.auto === false || this.snapshot[this.scope].auto === true) {
      return this.staged({ ...settings, auto: true }, "auto");
    }

    const { auto: _, ...rest } = settings;

    return this.staged(rest, "auto");
  }

  reloaded(snapshot: SettingsView) {
    return SettingsDraft.fromSnapshot(snapshot, this.scope, this.focus);
  }
}
