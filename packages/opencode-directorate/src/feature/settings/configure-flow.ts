// /directorate-configure's dialog walk over one directorate.json, shared by the TUI part (tui.ts) and the GUI part (gui.ts): each
// adapts its host's dialogs to Dialogs and binds the settings RPC (rpc.ts) to a location as Backend. The server checks
// models and thinking levels and writes the file. The flow only orchestrates dialogs and the settings RPC.

import { Effect, Match, Result, Schema } from "effect";

import { DEFAULT_BUDGET, ModeSchema } from "../../workflow/review/request.ts";
import { seatRef } from "../dispatch/seat.ts";
import {
  isSettingsChanged,
  normalizeSettings,
  sameSettings,
  SettingsScopeSchema,
} from "./file.ts";
import type { Settings, SettingsScope } from "./file.ts";
import type { SettingsView } from "./rpc.ts";
import {
  budgetOf,
  flowContext,
  isSave,
  lensesOff,
  modeFallback,
  panelDescription,
  scopeFallback,
  seatsFallback,
  SettingsDraft,
  unset,
} from "./wizard-draft.ts";
import type { FlowContext, MenuItem } from "./wizard-draft.ts";
import {
  editBudgets,
  editLenses,
  editMode,
  editPanel,
  editReviewScope,
} from "./wizard-editors.ts";
import type { Backend, DialogChoice, Dialogs } from "./wizard-ports.ts";
import { editSeats } from "./wizard-seats.ts";

export { backend, isWarning, SettingsError } from "./wizard-ports.ts";

export type { Backend, DialogChoice, Dialogs } from "./wizard-ports.ts";

/** Each scope's name in the menu's title. */
const SCOPE_TITLES = Schema.Record(SettingsScopeSchema, Schema.String).make({
  global: "Global Charter",
  project: "Local Jurisdiction",
});

/** Where a settings file is shown and there is none: no global config directory. */
export const NO_GLOBAL_FILE = "(no global config directory)";

/** Where a settings file is shown and there is none: the project directory holds the global file. */
export const NO_PROJECT_FILE =
  "none here: this project's .opencode/directorate.json is the global file";

const selectScope = (dialog: Dialogs, now: SettingsView) =>
  dialog.select<SettingsScope>({
    options: [
      now.files.global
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
      now.files.project
        ? {
            description: `${dialog.path(now.files.project)}: overrides global key by key`,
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

const menuOptions = (ctx: FlowContext, draft: Settings, changed: boolean) =>
  [
    {
      description: draft.default_scope ?? unset(scopeFallback(ctx.base)),
      title: "Default review scope",
      value: "review-scope",
    },
    {
      description: draft.mode ?? unset(modeFallback(ctx.base)),
      title: "Default mode",
      value: "mode",
    },
    {
      description: panelDescription(ctx.base, draft),
      title: "Panel by default",
      value: "panel",
    },
    {
      description:
        draft.panel?.models?.map(seatRef).join(", ") ??
        unset(seatsFallback(ctx.base)),
      title: "Directorate Seats (panel models)",
      value: "seats",
    },
    {
      description: `${ModeSchema.literals
        .map(
          (m) =>
            `${m} ${budgetOf(draft, m) ?? budgetOf(ctx.base, m) ?? DEFAULT_BUDGET[m]}`
        )
        .join(" · ")} min`,
      title: "Time budgets",
      value: "budgets",
    },
    {
      description: lensesOff(ctx.base, draft).join(", ") || "none",
      title: "Disabled lenses",
      value: "lenses",
    },
    {
      description: "unset every key; saving removes the file",
      group: "File",
      title: "Clear this file",
      value: "clear",
    },
    {
      description: ctx.dialog.path(ctx.now.files[ctx.scope] ?? ""),
      group: "File",
      title: changed ? "Save" : "Save (no changes)",
      value: "save",
    },
  ] satisfies readonly DialogChoice<MenuItem>[];

/** The editor behind a menu item other than Save. */
const menuAction = (item: Exclude<MenuItem, "save">) =>
  Match.value(item).pipe(
    Match.when("review-scope", () => editReviewScope),
    Match.when("mode", () => editMode),
    Match.when("panel", () => editPanel),
    Match.when("seats", () => editSeats),
    Match.when("budgets", () => editBudgets),
    Match.when("lenses", () => editLenses),
    Match.when(
      "clear",
      () => (_ctx: FlowContext, _draft: Settings) =>
        Effect.succeed<Settings>({})
    ),
    Match.exhaustive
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

const runMenu = Effect.fnUntraced(function* runMenu(start: FlowContext) {
  let ctx = start;
  let draft = normalizeSettings(ctx.now[ctx.scope]);
  let at: MenuItem | undefined;

  while (true) {
    const changed = !sameSettings(draft, ctx.now[ctx.scope]);

    const item = yield* ctx.dialog.select<MenuItem>({
      current: at,
      options: menuOptions(ctx, draft, changed),
      title: `The Directorate // ${SCOPE_TITLES[ctx.scope]}${changed ? " (unsaved)" : ""}`,
    });

    if (item === undefined) {
      if (yield* confirmDiscard(ctx.dialog, changed)) {
        return;
      }

      continue;
    }

    at = item;

    if (isSave(item)) {
      if (!changed) {
        return;
      }

      const result = yield* ctx.directorate
        .write({
          previous: ctx.now[ctx.scope],
          scope: ctx.scope,
          settings: draft,
        })
        .pipe(Effect.result);

      if (Result.isSuccess(result)) {
        const out = result.success;
        yield* ctx.dialog.toast({
          description: `${out.removed ? "Revoked" : "<Filed/Saved>"} ${ctx.dialog.path(out.path)}. Effective: ${out.effective}.`,
          title: "The Directorate",
          variant: "success",
        });

        return;
      }

      const conflict = isSettingsChanged(result.failure.reason);
      yield* ctx.dialog.alert({
        description: conflict
          ? `${ctx.dialog.path(ctx.now.files[ctx.scope] ?? "")} changed since it was read. It is shown as it is now: reapply your changes and save again.`
          : result.failure.message,
        title: "Directorate settings <rejected/not saved>",
      });

      if (conflict) {
        ctx = flowContext(
          ctx.dialog,
          ctx.directorate,
          yield* ctx.directorate.settings,
          ctx.scope
        );
        draft = normalizeSettings(ctx.now[ctx.scope]);
      }

      continue;
    }

    draft = yield* menuAction(item)(ctx, draft);
  }
});

/** /directorate-configure: pick a scope, change its settings, save. Escape goes back a step; nothing is written until Save. */
export const configure = Effect.fnUntraced(function* configure(
  dialog: Dialogs,
  directorate: Backend
) {
  const now = yield* directorate.settings;
  const scope = yield* selectScope(dialog, now);

  if (!scope) {
    return;
  }

  yield* runMenu(flowContext(dialog, directorate, now, scope));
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

    return;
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
    options: menuOptions(ctx, draft.settings, changed),
    title: `The Directorate // ${SCOPE_TITLES[draft.scope]}${changed ? " (unsaved)" : ""}`,
  });

  if (item === undefined) {
    return (yield* confirmDiscard(ctx.dialog, changed)) ? undefined : draft;
  }

  if (isSave(item)) {
    return changed
      ? yield* saveDraft(ctx, draft.staged(draft.settings, item))
      : undefined;
  }

  return draft.staged(yield* menuAction(item)(ctx, draft.settings), item);
});

export const configureWizard = Effect.fnUntraced(function* configureWizard(
  dialog: Dialogs,
  directorate: Backend
) {
  const snapshot = yield* directorate.settings;
  const scope = yield* selectScope(dialog, snapshot);

  if (!scope) {
    return;
  }

  let draft: SettingsDraft | undefined = new SettingsDraft(snapshot, scope);

  while (draft) {
    const ctx = flowContext(dialog, directorate, draft.snapshot, scope);

    draft = yield* draftMenuStep(ctx, draft);
  }
});
