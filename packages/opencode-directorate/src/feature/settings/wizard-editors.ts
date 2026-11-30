import { Effect, Schema } from "effect";

import {
  ModeSchema,
  ReviewScopeSchema,
} from "../../workflow/review/request.ts";
import type { Mode } from "../../workflow/review/request.ts";
import { BUDGET_RANGE, isBudgetMinutes } from "../../workflow/review/window.ts";
import { LensSchema } from "../ledger/entry.ts";
import type { Lens } from "../ledger/entry.ts";
import { isProjectScope, normalizeSettings } from "./file.ts";
import type { Settings } from "./file.ts";
import {
  budgetFallback,
  budgetOf,
  isPanelOn,
  lensesOff,
  modeFallback,
  panelFallback,
  panelState,
  scopeFallback,
  unset,
} from "./wizard-draft.ts";
import type { FlowContext, PanelChoice } from "./wizard-draft.ts";
import type { DialogChoice, Dialogs } from "./wizard-ports.ts";

/** The lenses menu's choice to drop this file's lenses and use the global setting. */
const isInherit = Schema.is(Schema.Literal("inherit"));

/** The Unset choice each key's menu offers: the key is dropped and falls back to the base. */
const isUnsetChoice = Schema.is(Schema.Literal("unset"));

const MODE_HINT = Schema.Record(ModeSchema, Schema.String).make({
  "code-quality": "adds maintainability and design",
  default: "functionality and test coverage",
  full: "every applicable lens",
});

const SCOPE_HINT = Schema.Record(ReviewScopeSchema, Schema.String).make({
  branch: "branch commits beyond the default branch plus uncommitted changes",
  local: "uncommitted changes only",
  repository: "whole repository, including unchanged files",
});

/** The budgets a review may be given, as the dialog's copy shows them. */
const budgetRange = `${BUDGET_RANGE.min}–${BUDGET_RANGE.max}`;

const choose = <V>(
  dialog: Dialogs,
  title: string,
  current: V,
  options: readonly DialogChoice<V>[]
) => dialog.select<V>({ current, options, title });

/** The settings with one mode's budget set, or unset when minutes is undefined. */
const withBudget = (s: Settings, mode: Mode, minutes: number | undefined) => {
  const { [mode]: _, ...others } = s.budget_minutes ?? {};

  return normalizeSettings({
    ...s,
    budget_minutes:
      minutes === undefined ? others : { ...others, [mode]: minutes },
  });
};

/** Each mode's budget as the budgets menu lists it. */
const budgetChoices = (base: Settings, s: Settings) =>
  ModeSchema.literals.map((m) => {
    const minutes = budgetOf(s, m);

    return {
      description:
        minutes === undefined
          ? unset(`${budgetFallback(base, m)} min`)
          : `${minutes} min`,
      title: m,
      value: m,
    };
  });

export const editBudgets = Effect.fnUntraced(function* editBudgets(
  ctx: FlowContext,
  draft: Settings
) {
  let current = draft;
  let at: Mode | undefined;

  while (true) {
    const mode = yield* ctx.dialog.select<Mode>({
      current: at,
      options: budgetChoices(ctx.base, current),
      title: "Time budgets (minutes)",
    });

    if (!mode) {
      return current;
    }

    const text = yield* ctx.dialog.prompt({
      description: `Minutes, ${budgetRange}; used as-is for panels too. Type "unset" to fall back to ${budgetFallback(ctx.base, mode)} min.`,
      title: `${mode} budget`,
      value: String(budgetOf(current, mode) ?? ""),
    });

    at = mode;

    if (text === undefined) {
      continue;
    }

    const minutes = ["", "unset"].includes(text.trim().toLowerCase())
      ? undefined
      : Number(text);

    if (minutes !== undefined && !isBudgetMinutes(minutes)) {
      yield* ctx.dialog.toast({
        description: `"${text}" is not ${budgetRange} minutes.`,
        variant: "error",
      });

      continue;
    }

    current = withBudget(current, mode, minutes);
  }
});

export const editLenses = Effect.fnUntraced(function* editLenses(
  ctx: FlowContext,
  draft: Settings
) {
  let current = draft;
  let at: Lens | "inherit" | undefined;

  while (true) {
    const off = new Set(lensesOff(ctx.base, current));

    const pick = yield* ctx.dialog.select<Lens | "inherit">({
      current: at,
      options: [
        ...LensSchema.literals.map((l) => ({
          description: off.has(l) ? "off" : "on",
          title: l,
          value: l,
        })),
        ...(isProjectScope(ctx.scope)
          ? [
              {
                disabled: !current.lenses?.disabled,
                title: "Use the global setting",
                value: "inherit" as const,
              },
            ]
          : []),
      ],
      title: "Lenses: Enter turns one on or off; Escape when done",
    });

    if (!pick) {
      return normalizeSettings(current);
    }

    at = pick;

    if (isInherit(pick)) {
      const { lenses: _, ...rest } = current;

      current = rest;
      continue;
    }

    if (!off.delete(pick)) {
      off.add(pick);
    }

    current = {
      ...current,
      lenses: { disabled: LensSchema.literals.filter((l) => off.has(l)) },
    };
  }
});

/** A key's select: its title, and what the key falls back to when unset. */
const KeyEditorSchema = Schema.Struct({
  fallback: Schema.String,
  title: Schema.String,
});

/** A key holding one of a set of literals: each in order with its hint, its current value, and how to set it. */
type LiteralEditor<L extends string> = typeof KeyEditorSchema.Type & {
  readonly current: L | undefined;
  readonly hints: Readonly<Record<L, string>>;
  readonly literals: readonly L[];
  readonly set: (value: L | undefined) => Settings;
};

/** Picks one of a key's literals, or Unset to drop the key; backing out keeps the draft. */
const editLiteral = Effect.fnUntraced(function* editLiteral<L extends string>(
  ctx: FlowContext,
  draft: Settings,
  editor: LiteralEditor<L>
) {
  const pick = yield* choose<L | "unset">(
    ctx.dialog,
    editor.title,
    editor.current ?? "unset",
    [
      ...editor.literals.map((value) => ({
        description: editor.hints[value],
        title: value,
        value,
      })),
      { description: unset(editor.fallback), title: "Unset", value: "unset" },
    ]
  );

  if (pick === undefined) {
    return draft;
  }

  return normalizeSettings(editor.set(isUnsetChoice(pick) ? undefined : pick));
});

export const editReviewScope = (ctx: FlowContext, draft: Settings) =>
  editLiteral(ctx, draft, {
    current: draft.default_scope,
    fallback: scopeFallback(ctx.base),
    hints: SCOPE_HINT,
    literals: ReviewScopeSchema.literals,
    set: (default_scope) => {
      const { default_scope: _, ...rest } = draft;

      return default_scope ? { ...rest, default_scope } : rest;
    },
    title: "Default review scope",
  });

export const editMode = (ctx: FlowContext, draft: Settings) =>
  editLiteral(ctx, draft, {
    current: draft.mode,
    fallback: modeFallback(ctx.base),
    hints: MODE_HINT,
    literals: ModeSchema.literals,
    set: (mode) => {
      const { mode: _, ...rest } = draft;

      return mode ? { ...rest, mode } : rest;
    },
    title: "Default mode",
  });

export const editPanel = Effect.fnUntraced(function* editPanel(
  ctx: FlowContext,
  draft: Settings
) {
  const on = yield* choose<PanelChoice>(
    ctx.dialog,
    "Panel by default",
    panelState(draft.panel?.enabled),
    [
      {
        description:
          "every review convenes Directorate Seats unless the request asks for one model",
        title: "On",
        value: "on",
      },
      {
        description:
          "Directorate Seats convene only when the request asks for a panel",
        title: "Off",
        value: "off",
      },
      {
        description: unset(panelFallback(ctx.base)),
        title: "Unset",
        value: "unset",
      },
    ]
  );

  if (!on) {
    return draft;
  }

  const { enabled: _, ...panel } = draft.panel ?? {};

  return normalizeSettings({
    ...draft,
    panel: isUnsetChoice(on) ? panel : { ...panel, enabled: isPanelOn(on) },
  });
});
