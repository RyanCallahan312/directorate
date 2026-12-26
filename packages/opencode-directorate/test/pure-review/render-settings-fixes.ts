import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import { Effect, Result, Schema } from "effect";

import { backend, configure } from "../../src/settings/configure-flow.ts";
import type { Dialogs } from "../../src/settings/configure-flow.ts";
import { SettingsSchema } from "../../src/settings/file.ts";
import type { Settings } from "../../src/settings/file.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const present = <T>(value: T | undefined): T => {
  assert.ok(value !== undefined, "expected a value");

  return value;
};

/**
 * Walks /directorate-configure's budget editor once: global scope, Time budgets, the standard mode, `text`, then back out
 * and Save. Returns what was written (undefined when nothing changed) and the error toasts shown.
 */
const enterBudget = async (text: string, global: Settings = {}) => {
  const answers = ["global", "budgets", "Single model", undefined, "save"];
  const errors: string[] = [];
  let written: Settings | undefined;

  const dialog: Dialogs = {
    alert: () => Effect.void,
    confirm: () => Effect.succeed(true),
    path: (p) => p,
    prompt: () => Effect.succeed(text),
    select: (o) => {
      const answer = answers.shift();

      return Effect.succeed(
        o.options.find((c) => String(c.value) === answer)?.value
      );
    },
    toast: (t) =>
      Effect.sync(() => {
        if (t.variant === "error") {
          errors.push(t.description);
        }
      }),
  };

  const view = {
    effective: "",
    files: { global: "/g/directorate.json" },
    global,
    models: [],
    project: {},
  };

  await runPromise(
    configure(
      dialog,
      backend(Effect.succeed(view), (input) =>
        Effect.sync(() => {
          written = input.settings;

          return { effective: "", path: "/g/directorate.json", removed: false };
        })
      )
    )
  );

  return { errors, written };
};

const decodes = (minutes: number) =>
  Result.isSuccess(
    Schema.decodeResult(SettingsSchema)({
      budget_minutes: { standard: minutes },
    })
  );

test("the settings dialog accepts exactly the budgets directorate.json's decoder accepts", async () => {
  const values = [2, 2.5, 240, 1.99, 0, -5, 241, 1000, Number.NaN];

  const walks = await Promise.all(
    values.map(async (minutes) => await enterBudget(String(minutes)))
  );

  for (const [i, { errors, written }] of walks.entries()) {
    const minutes = present(values[i]);

    const accepted =
      written?.profiles?.["standard"]?.budget_minutes === minutes;

    assert.equal(accepted, decodes(minutes), `${minutes} minutes`);
    assert.equal(errors.length, accepted ? 0 : 1, `${minutes} minutes`);

    if (!accepted) {
      assert.match(present(errors[0]), /is not 2–240 minutes/u);
    }
  }
});

test("the settings dialog resets a budget without changing another profile", async () => {
  const { errors, written } = await enterBudget("unset", {
    budget_minutes: { "deep-audit": 60, standard: 30 },
  });

  assert.deepEqual(errors, []);
  assert.equal(written?.profiles?.["standard"]?.budget_minutes, 20);
  assert.equal(written?.profiles?.["deep-audit"]?.budget_minutes, 60);
});
