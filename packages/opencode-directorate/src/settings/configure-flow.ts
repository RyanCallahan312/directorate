import { Effect, Match, Result, Schema } from "effect";

import { seatRef } from "#dispatch/seat.ts";
import { isProfileName, ModeSchema } from "#review/request.ts";
import {
  autoEnabled,
  defaultProfile,
  isSettingsChanged,
  isUnset,
  profilesOf,
  SettingsScopeSchema,
} from "#settings/file.ts";
import type { SettingsScope } from "#settings/file.ts";
import type { SettingsView } from "#settings/rpc.ts";
import { flowContext, isSave, SettingsDraft } from "#settings/wizard-draft.ts";
import type { FlowContext, MenuItem } from "#settings/wizard-draft.ts";
import {
  editAuto,
  editBudgets,
  editDescription,
  editLenses,
  editPolicy,
  editPanel,
  editReviewScope,
} from "#settings/wizard-editors.ts";
import type { Backend, DialogChoice, Dialogs } from "#settings/wizard-ports.ts";
import { editSeats } from "#settings/wizard-seats.ts";

export { backend, isWarning, SettingsError } from "#settings/wizard-ports.ts";

export type { Backend, DialogChoice, Dialogs } from "#settings/wizard-ports.ts";

const SCOPE_TITLES = Schema.Record(SettingsScopeSchema, Schema.String).make({
  global: "Global Charter",
  project: "Local Jurisdiction",
});

export const NO_GLOBAL_FILE = "(no global config directory)";

export const NO_PROJECT_FILE =
  "none here: this project's .opencode/directorate.jsonc is the global file";

const selectScope = (dialog: Dialogs, now: SettingsView) =>
  dialog.select<SettingsScope>({
    options: [
      now.files.global !== undefined && now.files.global !== ""
        ? {
            description: `${dialog.path(now.files.global)}: every repository`,
            title: SCOPE_TITLES.global,
            value: "global",
          }
        : {
            description: NO_GLOBAL_FILE,
            disabled: true,
            title: SCOPE_TITLES.global,
            value: "global",
          },
      now.files.project !== undefined && now.files.project !== ""
        ? {
            description: `${dialog.path(now.files.project)}: overrides global profiles by name`,
            title: `${SCOPE_TITLES.project} (This project)`,
            value: "project",
          }
        : {
            description: NO_PROJECT_FILE,
            disabled: true,
            title: `${SCOPE_TITLES.project} (This project)`,
            value: "project",
          },
    ],
    title: "The Directorate // Settings",
  });

const isBuiltin = Schema.is(ModeSchema);

const menuOptions = (ctx: FlowContext, draft: SettingsDraft) => {
  const p = draft.profile;
  const current = defaultProfile(draft.settings);
  const removable = !isBuiltin(draft.editing) && draft.editing !== current;

  return [
    { title: "Default profile", value: "default", description: current },
    { title: "Edit profile", value: "select", description: draft.editing },
    {
      title: "New profile…",
      value: "clone",
      description: `Copy ${draft.editing}`,
    },
    {
      title: "Delete profile",
      value: "delete",
      disabled: !removable,
      description: removable
        ? draft.editing
        : "Choose a non-default custom profile",
    },
    {
      title: "Auto",
      value: "auto",
      description: autoEnabled(draft.settings) ? "on" : "off",
    },
    {
      title: "Profile description",
      value: "description",
      description: p.description ?? "",
      group: draft.editing,
    },
    {
      title: "Review policy",
      value: "policy",
      description: p.policy,
      group: draft.editing,
    },
    {
      title: "Default review scope",
      value: "review-scope",
      description: p.default_scope,
      group: draft.editing,
    },
    {
      title: "Panel by default",
      value: "panel",
      description: p.panel.enabled ? "on" : "off",
      group: draft.editing,
    },
    {
      title: "Directorate Seats (panel models)",
      value: "seats",
      description: p.panel.models.map(seatRef).join(", "),
      group: draft.editing,
    },
    {
      title: "Time budgets",
      value: "budgets",
      description: `single ${p.budget_minutes} · panel ${p.panel.budget_minutes} · re-check ${p.recheck_budget_minutes} min`,
      group: draft.editing,
    },
    {
      title: "Disabled lenses",
      value: "lenses",
      description: p.lenses.disabled.join(", ") || "none",
      group: draft.editing,
    },
    {
      title: "Clear this file",
      value: "clear",
      description: "Saving removes this file",
      group: "File",
    },
    {
      title:
        draft.hasChanges || isUnset(draft.snapshot[draft.scope])
          ? "Save"
          : "Save (no changes)",
      value: "save",
      description: ctx.dialog.path(ctx.now.files[ctx.scope] ?? ""),
      group: "File",
    },
  ] satisfies readonly DialogChoice<MenuItem>[];
};

const selectProfile = Effect.fnUntraced(function* selectProfile(
  ctx: FlowContext,
  draft: SettingsDraft,
  makeDefault: boolean
) {
  const profiles = profilesOf(draft.settings);

  const name = yield* ctx.dialog.select<string>({
    title: makeDefault ? "Default profile" : "Edit profile",
    current: makeDefault ? defaultProfile(draft.settings) : draft.editing,
    options: Object.entries(profiles).map(([value, p]) => ({
      title: value,
      value,
      description: `${p.description ?? p.policy} · ${p.default_scope}`,
    })),
  });

  if (name === undefined) {
    return draft;
  }

  return makeDefault
    ? draft.staged(
        { ...draft.settings, profiles, default_profile: name },
        "default",
        name
      )
    : draft.staged(draft.settings, "select", name);
});

const cloneProfile = Effect.fnUntraced(function* cloneProfile(
  ctx: FlowContext,
  draft: SettingsDraft
) {
  const name = (yield* ctx.dialog.prompt({
    title: "New profile name",
    description: `Copy ${draft.editing}. Use a lowercase letter followed by lowercase letters, numbers, underscores or hyphens.`,
  }))?.trim();

  if (name === undefined) {
    return draft;
  }

  if (!isProfileName(name) || Object.hasOwn(profilesOf(draft.settings), name)) {
    yield* ctx.dialog.toast({
      description: "Choose a valid, unused profile name.",
      variant: "error",
    });

    return draft;
  }

  return draft.updated(draft.profile, "clone", name);
});

const removeProfile = (draft: SettingsDraft) => {
  const { [draft.editing]: _, ...profiles } = draft.settings.profiles ?? {};

  return draft.staged(
    { ...draft.settings, profiles },
    "delete",
    defaultProfile(draft.settings)
  );
};

const menuAction = (
  item: Exclude<MenuItem, "save">,
  ctx: FlowContext,
  draft: SettingsDraft
) =>
  Match.value(item).pipe(
    Match.when("default", () => selectProfile(ctx, draft, true)),
    Match.when("select", () => selectProfile(ctx, draft, false)),
    Match.when("clone", () => cloneProfile(ctx, draft)),
    Match.when("delete", () => Effect.succeed(removeProfile(draft))),
    Match.when("auto", () =>
      editAuto(ctx, draft.settings).pipe(
        Effect.map((enabled) =>
          enabled === undefined ? draft : draft.withAuto(enabled)
        )
      )
    ),
    Match.when("clear", () =>
      Effect.succeed(draft.staged({}, item, defaultProfile({})))
    ),
    Match.orElse((field) => {
      const editor = Match.value(field).pipe(
        Match.when("review-scope", () => editReviewScope),
        Match.when("description", () => editDescription),
        Match.when("policy", () => editPolicy),
        Match.when("panel", () => editPanel),
        Match.when("seats", () => editSeats),
        Match.when("budgets", () => editBudgets),
        Match.when("lenses", () => editLenses),
        Match.exhaustive
      );

      return editor(ctx, draft.profile).pipe(
        Effect.map((p) => draft.updated(p, item))
      );
    })
  );

const confirmDiscard = Effect.fnUntraced(function* confirmDiscard(
  dialog: Dialogs,
  changed: boolean
) {
  if (!changed) {
    return true;
  }

  const discard = yield* dialog.confirm({
    cancel: "Keep editing",
    confirm: "Discard",
    description: "Your Directorate settings changes have not been filed.",
    title: "Discard <unsaved/unfiled> changes?",
  });

  return Boolean(discard);
});

const saveDraft = Effect.fnUntraced(function* saveDraft(
  ctx: FlowContext,
  draft: SettingsDraft
) {
  const result = yield* ctx.directorate
    .write(draft.saveInput)
    .pipe(Effect.result);

  if (Result.isSuccess(result)) {
    const out = result.success;

    yield* ctx.dialog.toast({
      description: `${out.removed ? "Revoked" : "<Filed/Saved>"} ${ctx.dialog.path(out.path)}. Effective: ${out.effective}.`,
      title: "The Directorate",
      variant: "success",
    });

    return yield* Effect.undefined;
  }

  const conflict = isSettingsChanged(result.failure.reason);

  yield* ctx.dialog.alert({
    description: conflict
      ? `${ctx.dialog.path(draft.snapshot.files[draft.scope] ?? "")} changed since it was read. It is shown as it is now: reapply your changes and save again.`
      : result.failure.message,
    title: "Directorate settings <rejected/not saved>",
  });

  return conflict ? draft.reloaded(yield* ctx.directorate.settings) : draft;
});

const draftMenuStep = Effect.fnUntraced(function* draftMenuStep(
  ctx: FlowContext,
  draft: SettingsDraft
) {
  const changed = draft.hasChanges;

  const item = yield* ctx.dialog.select<MenuItem>({
    current: draft.focus,
    options: menuOptions(ctx, draft),
    title: `The Directorate // ${SCOPE_TITLES[draft.scope]}${changed ? " (unsaved)" : ""}`,
  });

  if (item === undefined) {
    return (yield* confirmDiscard(ctx.dialog, changed)) ? undefined : draft;
  }

  if (isSave(item)) {
    return changed || isUnset(draft.snapshot[draft.scope])
      ? yield* saveDraft(ctx, draft.staged(draft.settings, item))
      : undefined;
  }

  return yield* menuAction(item, ctx, draft);
});

export const configure = Effect.fnUntraced(function* configure(
  dialog: Dialogs,
  directorate: Backend
) {
  const snapshot = yield* directorate.settings;
  const scope = yield* selectScope(dialog, snapshot);

  if (!scope) {
    return;
  }

  let draft: SettingsDraft | undefined = SettingsDraft.fromSnapshot(
    snapshot,
    scope
  );

  while (draft) {
    const ctx = flowContext(dialog, directorate, draft.snapshot, scope);

    draft = yield* draftMenuStep(ctx, draft);
  }
});
