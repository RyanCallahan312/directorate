import { Effect, Schema } from "effect";

import { LensSchema } from "#ledger/entry.ts";
import type { Lens } from "#ledger/entry.ts";
import { ModeSchema, ReviewScopeSchema } from "#review/request.ts";
import { BUDGET_RANGE, isBudgetMinutes } from "#review/window.ts";
import {
  autoEnabled,
  builtInProfile,
  ProfileDescriptionSchema,
} from "#settings/file.ts";
import type { Profile, Settings } from "#settings/file.ts";
import type { FlowContext } from "#settings/wizard-draft.ts";

const MODE_HINT = Schema.Record(ModeSchema, Schema.String).make({
  "deep-audit": "every applicable lens, including broader concerns",
  iterate: "fast inner loop: defects in the touched risk surfaces",
  standard: "pre-merge review: defects, test gaps, and design notes",
});

const SCOPE_HINT = Schema.Record(ReviewScopeSchema, Schema.String).make({
  branch: "branch commits beyond the default branch plus uncommitted changes",
  local: "uncommitted changes only",
  staged: "what is staged for commit",
  unstaged: "tracked edits since staging",
  committed: "branch commits beyond the default branch, without local edits",
  repository: "whole repository, including unchanged files",
});

const budgetRange = `${BUDGET_RANGE.min}–${BUDGET_RANGE.max}`;

const validDescription = Schema.is(ProfileDescriptionSchema);

export const editDescription = Effect.fnUntraced(function* editDescription(
  ctx: FlowContext,
  p: Profile
) {
  const description = (yield* ctx.dialog.prompt({
    title: "Profile description",
    description:
      "When should an agent choose this profile? Use one line of up to 400 characters.",
    value: p.description ?? "",
  }))?.trim();

  if (description === undefined) {
    return p;
  }

  if (!validDescription(description)) {
    yield* ctx.dialog.toast({
      description: "Enter a single nonempty line of up to 400 characters.",
      variant: "error",
    });

    return p;
  }

  return { ...p, description };
});

export const editPolicy = Effect.fnUntraced(function* editPolicy(
  ctx: FlowContext,
  p: Profile
) {
  const policy = yield* ctx.dialog.select({
    title: "Review policy",
    current: p.policy,
    options: ModeSchema.literals.map((value) => ({
      value,
      title: value,
      description: MODE_HINT[value],
    })),
  });

  return policy ? { ...p, policy } : p;
});

export const editReviewScope = Effect.fnUntraced(function* editReviewScope(
  ctx: FlowContext,
  p: Profile
) {
  const scope = yield* ctx.dialog.select<string>({
    title: "Default review scope",
    current: p.default_scope,
    options: [
      ...ReviewScopeSchema.literals.map((value) => ({
        value,
        title: value,
        description: SCOPE_HINT[value],
      })),
      ...Object.entries(p.scopes).map(([value, def]) => ({
        value,
        title: value,
        description: `Named scope · ${def.scope}`,
      })),
    ],
  });

  return scope === undefined ? p : { ...p, default_scope: scope };
});

export const editAuto = Effect.fnUntraced(function* editAuto(
  ctx: FlowContext,
  settings: Settings
) {
  return yield* ctx.dialog.select<boolean>({
    title: "Auto",
    current: autoEnabled(settings),
    options: [
      {
        title: "On",
        value: true,
        description:
          "Guide agents to use The Directorate for code reviews and risky changes",
      },
      {
        title: "Off",
        value: false,
        description:
          "Use The Directorate only when explicitly requested or via /directorate-review",
      },
    ],
  });
});

export const editPanel = Effect.fnUntraced(function* editPanel(
  ctx: FlowContext,
  p: Profile
) {
  const enabled = yield* ctx.dialog.select<boolean>({
    title: "Panel by default",
    current: p.panel.enabled,
    options: [
      { title: "On", value: true },
      { title: "Off", value: false },
    ],
  });

  return enabled === undefined ? p : { ...p, panel: { ...p.panel, enabled } };
});

export const editLenses = Effect.fnUntraced(function* editLenses(
  ctx: FlowContext,
  p: Profile
) {
  const off = new Set(p.lenses.disabled);
  let current: Lens | undefined;

  while (true) {
    const pick = yield* ctx.dialog.select<Lens>({
      current,
      options: LensSchema.literals.map((value) => ({
        value,
        title: value,
        description: off.has(value) ? "off" : "on",
      })),
      title: "Lenses: Enter turns one on or off; Escape when done",
    });

    if (!pick) {
      return { ...p, lenses: { disabled: [...off] } };
    }

    current = pick;

    if (!off.delete(pick)) {
      off.add(pick);
    }
  }
});

const budgets = (p: Profile) => ({
  "Single model": p.budget_minutes,
  Panel: p.panel.budget_minutes,
  "Re-check": p.recheck_budget_minutes,
});

export const editBudgets = Effect.fnUntraced(function* editBudgets(
  ctx: FlowContext,
  p: Profile
) {
  const values = budgets(p);
  const defaults = budgets(builtInProfile(p.policy));
  const choices = ["Single model", "Panel", "Re-check"] as const;
  let current: (typeof choices)[number] | undefined;

  while (true) {
    const choice = yield* ctx.dialog.select<(typeof choices)[number]>({
      current,
      title: "Time budgets (minutes)",
      options: choices.map((value) => ({
        value,
        title: value,
        description: `${values[value]} min`,
      })),
    });

    if (!choice) {
      return {
        ...p,
        budget_minutes: values["Single model"],
        recheck_budget_minutes: values["Re-check"],
        panel: { ...p.panel, budget_minutes: values.Panel },
      };
    }

    current = choice;

    const text = yield* ctx.dialog.prompt({
      title: `${choice} budget`,
      description: `Minutes, ${budgetRange}. Type "unset" to reset to ${defaults[choice]} min.`,
      value: String(values[choice]),
    });

    if (text === undefined) {
      continue;
    }

    const minutes = ["", "unset"].includes(text.trim().toLowerCase())
      ? defaults[choice]
      : Number(text);

    if (isBudgetMinutes(minutes)) {
      values[choice] = minutes;
    } else {
      yield* ctx.dialog.toast({
        description: `"${text}" is not ${budgetRange} minutes.`,
        variant: "error",
      });
    }
  }
});
