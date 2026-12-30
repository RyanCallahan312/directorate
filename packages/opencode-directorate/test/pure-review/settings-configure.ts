import { afterEach, test } from "bun:test";
// /directorate-configure's walk against scripted dialogs and a scripted settings RPC: the scope picker without a global
// file, why a save was refused, a file that changed under the dialog, and how the host adapter ends a run.
import assert from "node:assert/strict";

import { Effect } from "effect";

import {
  configureFromHost,
  fromHost,
  rpcBackend,
} from "../../src/settings/configure-client.ts";
import {
  backend,
  configure,
  NO_GLOBAL_FILE,
  NO_PROJECT_FILE,
  SettingsError,
} from "../../src/settings/configure-flow.ts";
import type { Dialogs } from "../../src/settings/configure-flow.ts";
import type { Settings } from "../../src/settings/file.ts";
import type { SettingsView, WriteInput } from "../../src/settings/rpc.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

interface Option {
  title: string;
  description?: string;
  disabled?: boolean;
}

interface Seen {
  title: string;
  options: Option[];
}

/** Dialogs that answer each select with the option of the next title (undefined backs out) and record what they showed. */
const scripted = (answers: (string | undefined)[], prompts: string[] = []) => {
  const seen: Seen[] = [];
  const alerts: string[] = [];

  const dialogs: Dialogs = {
    alert: (a) =>
      Effect.sync(() => {
        alerts.push(a.description);
      }),
    confirm: () => Effect.succeed(true),
    path: (p) => p,
    prompt: () => Effect.succeed(prompts.shift()),
    select: (o) =>
      Effect.sync(() => {
        seen.push({ options: [...o.options], title: o.title });
        const answer = answers.shift();
        const choice = o.options.find((c) => c.title === answer);

        assert.ok(
          answer === undefined || (choice && !(choice.disabled === true)),
          `"${answer}" not offered in "${o.title}"`
        );

        return choice?.value;
      }),
    toast: () => Effect.void,
  };

  return { alerts, dialogs, left: () => answers.length, seen };
};

const view = (global: Settings, files: SettingsView["files"]) => ({
  effective: "",
  files,
  global,
  models: [{ name: "A", ref: "p/a", variants: [] }],
  project: {},
});

const GLOBAL = "/g/directorate.json";

test("the wizard displays the menu in command order with scope labels and fallbacks", async () => {
  const snapshot = view({ mode: "deep-audit" }, { global: GLOBAL });

  const { dialogs, seen } = scripted([
    "Global Charter",
    "Default profile",
    undefined,
    "Clear this file",
    "Save",
  ]);

  const writes: WriteInput[] = [];

  await runPromise(
    configure(
      dialogs,
      backend(Effect.succeed(snapshot), (input) =>
        Effect.sync(() => {
          writes.push(input);

          return { effective: "", path: GLOBAL, removed: true };
        })
      )
    )
  );

  assert.deepEqual(
    seen[0]?.options.map((option) => option.title),
    ["Global Charter", "Local Jurisdiction (This project)"]
  );
  assert.equal(seen[0]?.options[1]?.disabled, true);
  assert.equal(seen[0]?.options[1]?.description, NO_PROJECT_FILE);
  assert.deepEqual(
    seen[1]?.options.map((option) => option.title),
    [
      "Default profile",
      "Edit profile",
      "New profile…",
      "Delete profile",
      "Auto",
      "Profile description",
      "Review policy",
      "Default review scope",
      "Panel by default",
      "Directorate Seats (panel models)",
      "Time budgets",
      "Disabled lenses",
      "Clear this file",
      "Save (no changes)",
    ]
  );
  assert.equal(seen[2]?.options[0]?.title, "iterate");
  assert.deepEqual(seen[3], seen[1]);
  assert.deepEqual(writes, [
    { previous: { mode: "deep-audit" }, scope: "global", settings: {} },
  ]);
});

test("legacy mode budgets populate independent profiles in the picker", async () => {
  const snapshot = view(
    { budget_minutes: { "deep-audit": 45, standard: 15 }, mode: "standard" },
    { global: GLOBAL }
  );

  const { dialogs, left, seen } = scripted([
    "Global Charter",
    "Default profile",
    undefined,
    undefined,
  ]);

  await runPromise(
    configure(
      dialogs,
      backend(Effect.succeed(snapshot), () =>
        Effect.sync(() => {
          throw new Error("backing out saves nothing");
        })
      )
    )
  );

  const shown = (at: number, titles: readonly string[] = []) =>
    seen[at]?.options
      .filter(({ title }) => titles.length === 0 || titles.includes(title))
      .map(({ description, title }) => ({ description, title }));

  assert.equal(left(), 0);
  assert.deepEqual(shown(1, ["Default profile", "Time budgets"]), [
    { description: "standard", title: "Default profile" },
    {
      description: "single 15 · panel 15 · re-check 10 min",
      title: "Time budgets",
    },
  ]);
  assert.deepEqual(
    shown(2)?.map((o) => o.title),
    ["iterate", "standard", "deep-audit"]
  );
});

test("a new profile copies the selected profile and edits remain isolated", async () => {
  const { dialogs, left } = scripted(
    [
      "Global Charter",
      "New profile…",
      "Profile description",
      "Disabled lenses",
      "correctness",
      undefined,
      "Review policy",
      "iterate",
      "Default profile",
      "quick",
      "Save",
    ],
    ["quick", "Small backend fixes."]
  );

  const writes: WriteInput[] = [];
  await runPromise(
    configure(
      dialogs,
      backend(
        Effect.succeed(
          view({ lenses: { disabled: ["correctness"] } }, { global: GLOBAL })
        ),
        (input) =>
          Effect.sync(() => {
            writes.push(input);

            return { effective: "", path: GLOBAL, removed: false };
          })
      )
    )
  );
  assert.equal(left(), 0);
  const saved = writes[0]?.settings;
  assert.equal(saved?.default_profile, "quick");
  assert.equal(saved?.profiles?.["quick"]?.policy, "iterate");
  assert.equal(saved?.profiles?.["quick"]?.description, "Small backend fixes.");
  assert.match(
    saved?.profiles?.["standard"]?.description ?? "",
    /Routine pull requests/u
  );
  assert.deepEqual(saved?.profiles?.["quick"]?.lenses.disabled, []);
  assert.deepEqual(saved?.profiles?.["standard"]?.lenses.disabled, [
    "correctness",
  ]);
});

test("without a global config directory the Global Charter is shown but cannot be picked", async () => {
  const { dialogs, seen } = scripted([undefined]);

  await runPromise(
    configure(
      dialogs,
      backend(
        Effect.succeed(view({}, { project: "/p/.opencode/x.json" })),
        () =>
          Effect.sync(() => {
            throw new Error("no write expected");
          })
      )
    )
  );

  const global = seen[0]?.options.find((o) => o.title === "Global Charter");
  assert.equal(global?.disabled, true);
  assert.equal(global?.description, NO_GLOBAL_FILE);
  assert.equal(
    seen[0]?.options.find((o) => o.title.startsWith("Local Jurisdiction"))
      ?.disabled,
    undefined
  );
});

test("a file changed under the dialog is read again and the walk continues from it", async () => {
  const reads = [
    view({ mode: "deep-audit" }, { global: GLOBAL }),
    view({ mode: "iterate" }, { global: GLOBAL }),
  ];

  const writes: WriteInput[] = [];

  const { alerts, dialogs, left, seen } = scripted([
    "Global Charter",
    "Default profile",
    "standard",
    "Save",
    // Back at the menu, showing the file as it is now.
    "Default profile",
    "standard",
    "Save",
  ]);

  await runPromise(
    configure(
      dialogs,
      backend(
        Effect.sync(() => reads.shift() ?? assert.fail("read too often")),
        (input) =>
          Effect.suspend(() => {
            writes.push(input);

            return writes.length === 1
              ? Effect.fail(
                  new SettingsError({ message: "changed", reason: "changed" })
                )
              : Effect.succeed({ effective: "", path: GLOBAL, removed: false });
          })
      )
    )
  );

  assert.equal(left(), 0);
  assert.equal(reads.length, 0, "the settings were read again");
  assert.match(alerts[0] ?? "", /changed since it was read/u);

  const menus = seen.filter((s) =>
    s.title.startsWith("The Directorate // Global")
  );

  assert.equal(
    menus.at(-1)?.options.find((o) => o.title === "Default profile")
      ?.description,
    "standard"
  );
  assert.equal(
    menus
      .find((m, i) => i > 0 && !m.title.includes("unsaved"))
      ?.options.find((o) => o.title === "Default profile")?.description,
    "iterate",
    "after the reload the menu starts from the fresh file"
  );
  assert.deepEqual(
    writes.map((w) => w.previous),
    [{ mode: "deep-audit" }, { mode: "iterate" }],
    "the second save names the fresh file as its previous"
  );
});

test("a refused save keeps the draft to fix, and saves against the same file", async () => {
  const writes: WriteInput[] = [];

  const { alerts, dialogs, left } = scripted([
    "Global Charter",
    "Default profile",
    "deep-audit",
    "Save",
    "Save",
  ]);

  await runPromise(
    configure(
      dialogs,
      backend(Effect.succeed(view({}, { global: GLOBAL })), (input) =>
        Effect.suspend(() => {
          writes.push(input);

          return writes.length === 1
            ? Effect.fail(
                new SettingsError({
                  message: "Settings are busy.",
                  reason: "busy",
                })
              )
            : Effect.succeed({ effective: "", path: GLOBAL, removed: false });
        })
      )
    )
  );

  assert.equal(left(), 0);
  assert.deepEqual(alerts, ["Settings are busy."]);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0], writes[1]);
  assert.deepEqual(writes[0]?.previous, {});
  assert.equal(writes[0]?.settings.default_profile, "deep-audit");
});

test("resetting seats and budgets restores the built-in values for that policy", async () => {
  let written: Settings | undefined;

  const { dialogs, left } = scripted(
    [
      "Global Charter",
      "Directorate Seats (panel models)",
      "Remove all",
      undefined,
      "Time budgets",
      "Single model",
      undefined,
      "Save",
    ],
    ["unset"]
  );

  await runPromise(
    configure(
      dialogs,
      backend(
        Effect.succeed(
          view(
            {
              budget_minutes: { "deep-audit": 30 },
              mode: "deep-audit",
              panel: { models: [{ model: "p/a" }] },
            },
            { global: GLOBAL }
          )
        ),
        (input) =>
          Effect.sync(() => {
            written = input.settings;

            return { effective: "", path: GLOBAL, removed: false };
          })
      )
    )
  );

  assert.equal(left(), 0);
  assert.equal(written?.profiles?.["deep-audit"]?.budget_minutes, 60);
  assert.ok(written?.profiles?.["deep-audit"]?.panel.models.length);
});

test("choosing Model default seats the model with no variant, and clears a seat's variant", async () => {
  let written: Settings | undefined;

  const { dialogs, left, seen } = scripted([
    "Global Charter",
    "Directorate Seats (panel models)",
    "Add a Seat…",
    "p/b",
    "Model default",
    "p/b",
    "Thinking level…",
    "Model default",
    undefined,
    "Save",
  ]);

  await runPromise(
    configure(
      dialogs,
      backend(
        Effect.succeed({
          ...view(
            { panel: { models: [{ model: "p/b", variant: "high" }] } },
            { global: GLOBAL }
          ),
          models: [{ name: "B", ref: "p/b", variants: ["high", "xhigh"] }],
        }),
        (input) =>
          Effect.sync(() => {
            written = input.settings;

            return { effective: "", path: GLOBAL, removed: false };
          })
      )
    )
  );

  assert.equal(left(), 0);
  assert.deepEqual(written?.profiles?.["standard"]?.panel.models, [
    { model: "p/b" },
    { model: "p/b" },
  ]);
  assert.deepEqual(
    seen
      .filter((s) => s.title.startsWith("Thinking level"))
      .map((s) => s.options.map((o) => o.title)),
    [
      ["high", "xhigh", "Model default"],
      ["high", "xhigh", "Model default"],
    ]
  );
});

test("a settings RPC rejection keeps its reason; other host failures have none", async () => {
  const rejected = await runPromise(
    Effect.flip(
      fromHost(
        async () =>
          await Promise.reject(
            Object.assign(new Error("Settings changed"), {
              data: { reason: "changed" },
              type: "rejected",
            })
          )
      )
    )
  );

  assert.equal(rejected.reason, "changed");
  assert.equal(rejected.message, "Settings changed");

  const other = await runPromise(
    Effect.flip(
      fromHost(async () => await Promise.reject(new Error("offline")))
    )
  );

  assert.equal(other.reason, undefined);
  assert.equal(other.message, "offline");
});

test("rpcBackend calls the settings RPC with the same options each time", async () => {
  const calls: unknown[] = [];

  const b = rpcBackend(
    {
      settings: async (_, options: { location: string }) => {
        calls.push(["settings", options]);

        return await Promise.resolve(view({}, { global: GLOBAL }));
      },
      write: async (input, options) => {
        calls.push(["write", input.scope, options]);

        return await Promise.resolve({
          effective: "",
          path: GLOBAL,
          removed: true,
        });
      },
    },
    { location: "/here" }
  );

  await runPromise(b.settings);
  await runPromise(b.write({ previous: {}, scope: "global", settings: {} }));
  assert.deepEqual(calls, [
    ["settings", { location: "/here" }],
    ["write", "global", { location: "/here" }],
  ]);
});

test("configureFromHost ends an interrupted walk quietly, with or without a signal, and throws other failures readably", async () => {
  const { dialogs } = scripted([]);

  await configureFromHost(
    dialogs,
    backend(Effect.interrupt, () => Effect.interrupt)
  );

  const boom = new Error("boom");

  await assert.rejects(
    configureFromHost(
      dialogs,
      backend(
        Effect.sync(() => {
          throw boom;
        }),
        () => Effect.interrupt
      )
    ),
    (error: Error) => {
      assert.match(error.message, /boom/u);
      assert.equal(error.cause, boom);

      return true;
    }
  );
});

test("configureFromHost alerts on both settings read and dialog failures", async () => {
  const { alerts, dialogs } = scripted([]);
  const snapshot = view({}, { global: GLOBAL });

  await configureFromHost(
    dialogs,
    rpcBackend(
      {
        settings: async () => await Promise.reject(new Error("read refused")),
        write: async () => await Promise.reject(new Error("unexpected write")),
      },
      {}
    )
  );
  await configureFromHost(
    {
      ...dialogs,
      select: () =>
        fromHost(async () => await Promise.reject(new Error("dialog refused"))),
    },
    backend(Effect.succeed(snapshot), () =>
      Effect.sync(() => {
        throw new Error("unexpected write");
      })
    )
  );

  assert.deepEqual(alerts, ["read refused", "dialog refused"]);
});

test("the wizard sends the exact previous object and leaves proposed seat validation to Save", async () => {
  const panelOff = { panel: { enabled: false } };
  const previous: Settings = { ...panelOff, mode: "deep-audit" };

  const model = "p/model#listed";

  const snapshot = {
    ...view(previous, { global: GLOBAL }),
    models: [{ name: "Host-listed model", ref: model, variants: [] }],
  };

  const { alerts, dialogs } = scripted([
    "Global Charter",
    "Directorate Seats (panel models)",
    "Remove all",
    "Add a Seat…",
    model,
    undefined,
    "Save",
  ]);

  const writes: WriteInput[] = [];

  await runPromise(
    configure(
      dialogs,
      backend(Effect.succeed(snapshot), (input) =>
        Effect.sync(() => writes.push(input)).pipe(
          Effect.andThen(
            Effect.fail(
              new SettingsError({ message: "Invalid seat", reason: "invalid" })
            )
          )
        )
      )
    )
  );

  assert.equal(writes.length, 1);
  const [write] = writes;
  assert.ok(write);
  assert.equal(write.previous, previous);
  assert.deepEqual(Object.keys(previous), ["panel", "mode"]);
  assert.deepEqual(write.settings.profiles?.["deep-audit"]?.panel.models, [
    { model },
  ]);
  assert.deepEqual(alerts, ["Invalid seat"]);
});

test("toggling Auto persists across profile edits and overrides global off in a project", async () => {
  const globalWrites: WriteInput[] = [];

  const first = scripted([
    "Global Charter",
    "Auto",
    "Off",
    "Default profile",
    "iterate",
    "Save",
  ]);

  await runPromise(
    configure(
      first.dialogs,
      backend(Effect.succeed(view({}, { global: GLOBAL })), (input) =>
        Effect.sync(() => {
          globalWrites.push(input);

          return { effective: "", path: GLOBAL, removed: false };
        })
      )
    )
  );

  assert.equal(first.left(), 0);
  assert.equal(globalWrites[0]?.settings.auto, false);
  assert.equal(globalWrites[0]?.settings.default_profile, "iterate");

  // Toggling Off then back On in a clean global file returns to unchanged (no unsaved marker).
  const reverted = scripted([
    "Global Charter",
    "Auto",
    "Off",
    "Auto",
    "On",
    undefined,
  ]);

  await runPromise(
    configure(
      reverted.dialogs,
      backend(Effect.succeed(view({}, { global: GLOBAL })), () =>
        Effect.sync(() => {
          throw new Error("no save expected");
        })
      )
    )
  );

  assert.equal(reverted.left(), 0);
  assert.doesNotMatch(reverted.seen.at(-1)?.title ?? "", /\(unsaved\)/u);

  // A project scope inherits global off and writes explicit true to re-enable auto locally.
  const projectWrites: WriteInput[] = [];

  const local = scripted([
    "Local Jurisdiction (This project)",
    "Auto",
    "On",
    "Save",
  ]);

  await runPromise(
    configure(
      local.dialogs,
      backend(
        Effect.succeed({
          ...view(
            { auto: false },
            {
              global: GLOBAL,
              project: "/p/.opencode/directorate.jsonc",
            }
          ),
        }),
        (input) =>
          Effect.sync(() => {
            projectWrites.push(input);

            return {
              effective: "",
              path: "/p/.opencode/directorate.jsonc",
              removed: false,
            };
          })
      )
    )
  );

  assert.equal(local.left(), 0);
  assert.equal(
    local.seen[1]?.options.find((o) => o.title === "Auto")?.description,
    "off"
  );
  assert.equal(projectWrites[0]?.settings.auto, true);
});
