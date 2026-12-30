import { test } from "bun:test";
// Settings through the plugin: /directorate-configure in the TUI and OpenCode Desktop, and directorate_configure.
import assert from "node:assert/strict";

import { Agent, Skill } from "@opencode/plugin/effect";
import { Effect, FileSystem, Path, Schema } from "effect";
import type { Types } from "effect";

import { DEFAULT_BUDGET, PANEL_BUDGET_FACTOR } from "../src/review/request.ts";
import { SealJson } from "../src/seal/record.ts";
import { SettingsJson } from "../src/settings/file.ts";
import type { WriteInput, WriteResult } from "../src/settings/rpc.ts";
import { readText, runScoped, scopedTest, writeText } from "./effect-test.ts";
import {
  globalSettings,
  DirectorateRpc,
  harness,
  home,
  present,
  reload,
  repo,
  sealOf,
  state,
} from "./harness.ts";
import type { SessionHookEvent, ToolInput } from "./harness.ts";
import {
  add,
  desktop,
  esc,
  pick,
  readSealJson,
  tui,
} from "./plugin-support.ts";

const decodeProfiles = Schema.decodeSync(SettingsJson);

test("Desktop configuration stops when its plugin is unloaded during a dialog", async () => {
  const dir = repo();
  const { client } = await harness(dir);
  const controller = new AbortController();

  const d = await desktop(
    client,
    { location: { directory: dir } },
    [
      (dialog) => {
        controller.abort();

        return pick("Global Charter")(dialog);
      },
    ],
    controller.signal
  );

  await d.command.run();
  assert.deepEqual(
    d.seen.map((dialog) => dialog.title),
    ["The Directorate // Settings"]
  );
  assert.deepEqual(d.alerts, []);
  assert.deepEqual(d.toasts, []);
});

test(
  "/directorate-configure in the TUI: a slash and palette command whose dialogs write directorate.jsonc through the RPC",
  scopedTest(function* savesFromTui() {
    const dir = repo();
    const { client } = yield* Effect.promise(async () => await harness(dir));

    const t = tui(client, dir, [
      pick("Global Charter"),
      pick("Default profile"),
      pick("deep-audit"),
      pick("Default review scope"),
      pick("local"),
      pick("Panel by default"),
      pick("On"),
      pick("Directorate Seats (panel models)"),
      pick("Remove all"),
      pick("Add a Seat…"),
      (d) => {
        assert.deepEqual(
          (d.options ?? []).map((o) => o.title),
          ["prov/alpha", "prov/beta"],
          "disabled models are not offered"
        );

        return pick("prov/alpha")(d);
      },
      pick("xhigh"),
      pick("Add a Seat…"),
      pick("prov/beta"),
      pick("prov/beta"),
      pick("Move up"),
      esc,
      pick("Time budgets"),
      pick("Single model"),
      () => "500",
      pick("Single model"),
      () => "45",
      esc,
      pick("Disabled lenses"),
      pick("ux"),
      pick("docs"),
      pick("ux"),
      esc,
      (d) => {
        assert.match(d.title, /Global Charter \(unsaved\)/u);

        return pick("Save")(d);
      },
    ]);

    assert.equal(t.command.id, "directorate.configure");
    assert.equal(
      t.layer.mode,
      "global",
      "a base-mode layer's slash command never completes in the prompt"
    );
    assert.deepEqual(t.command.slash, { name: "directorate-configure" });
    assert.equal(t.command.palette, true);
    yield* Effect.promise(t.run);
    assert.equal(t.left(), 0);
    assert.deepEqual(t.alerts, []);
    assert.match(present(t.toasts[0]?.message), /"500" is not 2–240 minutes/u);
    const saved = decodeProfiles(yield* readText(globalSettings));
    assert.equal(saved.default_profile, "deep-audit");
    assert.equal(saved.profiles?.["standard"]?.default_scope, "branch");
    assert.deepEqual(saved.profiles?.["deep-audit"], {
      description:
        "High-risk or wide-ranging changes such as data migrations, authorization changes and major releases. Include operations, documentation and UX.",
      policy: "deep-audit",
      budget_minutes: 45,
      recheck_budget_minutes: 30,
      default_scope: "local",
      scopes: {},
      lenses: { disabled: ["docs"] },
      panel: {
        enabled: true,
        budget_minutes: 90,
        models: [
          { model: "prov/beta" },
          { model: "prov/alpha", variant: "xhigh" },
        ],
      },
    });
    assert.equal(t.toasts[1]?.variant, "success");
    assert.match(
      present(t.toasts[1]?.message),
      /Effective: profile deep-audit .*scope local .*panel on .*45 min.*lenses off docs/u
    );
  })
);

test(
  "/directorate-configure in OpenCode Desktop: the built GUI bundle runs the same walk through the session's server",
  scopedTest(function* savesFromDesktop() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = repo();
    const { client } = yield* Effect.promise(async () => await harness(dir));

    const d = yield* Effect.promise(
      async () =>
        await desktop(client, { location: { directory: dir } }, [
          (x) => {
            assert.deepEqual(
              (x.options ?? []).map((o) => o.title),
              ["Global Charter", "Local Jurisdiction (This project)"]
            );

            return pick("Local Jurisdiction (This project)")(x);
          },
          pick("Default profile"),
          pick("deep-audit"),
          pick("Time budgets"),
          pick("Single model"),
          (x) => {
            assert.match(
              present(x.description),
              /Type "unset" to reset to 60 min/u
            );

            return "30";
          },
          pick("Panel"),
          () => "unset",
          esc,
          (x) => {
            assert.equal(
              (x.options ?? []).find((o) => o.title === "Save")?.group,
              "File"
            );

            return pick("Save")(x);
          },
        ])
    );

    assert.equal(d.command.id, "configure");
    assert.deepEqual(d.command.slash, { name: "directorate-configure" });
    yield* Effect.promise(async () => {
      await d.command.run();
    });
    assert.equal(d.left(), 0);
    assert.deepEqual(d.alerts, []);

    const saved = decodeProfiles(
      yield* readText(path.join(dir, ".opencode", "directorate.jsonc"))
    );

    assert.equal(saved.default_profile, "deep-audit");
    assert.equal(saved.profiles?.["deep-audit"]?.budget_minutes, 30);
    assert.equal(saved.profiles?.["deep-audit"]?.panel.budget_minutes, 90);
    assert.equal(d.toasts[0]?.variant, "success");
    assert.match(
      present(d.toasts[0]?.description),
      /Effective: profile deep-audit .*30 min/u
    );

    // The app's select has no disabled options: in the home directory, "Local Jurisdiction (This project)" is left out.
    yield* fs.makeDirectory(home, { recursive: true });
    const h = yield* Effect.promise(async () => await harness(home));

    const x = yield* Effect.promise(
      async () =>
        await desktop(h.client, { location: { directory: home } }, [
          (s) => {
            assert.deepEqual(
              (s.options ?? []).map((o) => o.title),
              ["Global Charter"]
            );

            esc();
          },
        ])
    );

    yield* Effect.promise(async () => {
      await x.command.run();
    });
    assert.equal(x.left(), 0);
  })
);

test(
  "/directorate-configure in the TUI: project over global, a rejected save is shown and fixable, unsaved changes need confirming",
  scopedTest(function* validatesTuiDraft() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = repo();
    const { client } = yield* Effect.promise(async () => await harness(dir));
    yield* writeText(
      globalSettings,
      JSON.stringify({ lenses: { disabled: ["ux"] }, mode: "standard" })
    );
    yield* writeText(
      path.join(dir, ".opencode", "directorate.jsonc"),
      JSON.stringify({ panel: { models: [{ model: "prov/off" }] } })
    );

    const t = tui(client, dir, [
      pick("Local Jurisdiction (This project)"),
      (d) => {
        const by = Object.fromEntries(
          (d.options ?? []).map((o) => [o.title, o.description])
        );

        assert.equal(
          by["Default profile"],
          "standard",
          "the global default is initially selected"
        );
        assert.equal(by["Disabled lenses"], "ux");
        assert.equal(by["Directorate Seats (panel models)"], "prov/off");

        return pick("Disabled lenses")(d);
      },
      (d) => {
        assert.equal(
          (d.options ?? []).find((o) => o.title === "ux")?.description,
          "off"
        );

        return pick("ux")(d);
      },
      esc,
      pick("Save"),
      pick("Directorate Seats (panel models)"),
      pick("prov/off"),
      pick("Remove"),
      esc,
      ...["iterate", "deep-audit"].flatMap((name) => [
        pick("Edit profile"),
        pick(name),
        pick("Directorate Seats (panel models)"),
        pick("Remove all"),
        esc,
      ]),
      pick("Save"),
    ]);

    yield* Effect.promise(t.run);
    assert.equal(t.left(), 0);
    assert.match(present(t.alerts[0]?.title), /not saved/u);
    assert.match(
      present(t.alerts[0]?.message),
      /prov\/off is not an available chat model/u
    );

    const saved = decodeProfiles(
      yield* readText(path.join(dir, ".opencode", "directorate.jsonc"))
    );

    assert.deepEqual(saved.profiles?.["standard"]?.lenses.disabled, []);
    assert.deepEqual(saved.profiles?.["iterate"]?.lenses.disabled, ["ux"]);
    assert.match(present(t.toasts[0]?.message), /Effective: profile standard/u);

    // Escape with unsaved changes asks first; keeping them returns to the menu.
    const before = yield* readText(globalSettings);

    const u = tui(client, dir, [
      pick("Global Charter"),
      pick("Default profile"),
      pick("deep-audit"),
      esc,
      () => false,
      esc,
      () => true,
    ]);

    yield* Effect.promise(u.run);
    assert.equal(u.left(), 0);
    assert.equal(u.seen.filter((d) => d.kind === "confirm").length, 2);
    assert.equal(
      yield* readText(globalSettings),
      before,
      "discarded changes are not written"
    );

    // In the home directory the project file would be the global one: there is no project scope.
    yield* fs.makeDirectory(home, { recursive: true });
    const h = yield* Effect.promise(async () => await harness(home));

    const x = tui(h.client, home, [
      (d) => {
        assert.equal(
          (d.options ?? []).find(
            (o) => o.title === "Local Jurisdiction (This project)"
          )?.disabled,
          true
        );

        esc();
      },
    ]);

    yield* Effect.promise(x.run);
    assert.equal(x.left(), 0);
    const { write } = h.client.rpc(DirectorateRpc);
    assert.ok(write);
    yield* Effect.promise(async () => {
      await assert.rejects(
        write({ scope: "project", settings: { mode: "deep-audit" } }),
        {
          message: /^No project settings here/u,
          type: "rejected",
        }
      );
    });
    assert.equal(
      yield* readText(globalSettings),
      before,
      "the global file is untouched"
    );

    // A settings file the server cannot read is reported, not edited over.
    yield* writeText(globalSettings, `{ "mode": "fast" }`);
    const b = tui(client, dir, []);
    yield* Effect.promise(b.run);
    assert.match(
      present(b.alerts[0]?.message),
      /directorate\.jsonc is not valid Directorate settings/u
    );
  })
);

test(
  "directorate_configure rejects an invalid other scope before changing global settings",
  scopedTest(function* rejectsInvalidOtherScope() {
    const path = yield* Path.Path;
    const dir = repo();
    const { call } = yield* Effect.promise(async () => await harness(dir));
    // Tools are served once boot is over: a flat file written from here on is not upgraded.
    yield* Effect.promise(
      async () =>
        await call("directorate_configure", { action: "show" }, "build", "cfg")
    );
    yield* writeText(path.join(dir, ".opencode/directorate.jsonc"), "{invalid");
    yield* writeText(globalSettings, '{"mode":"deep-audit"}\n');

    for (const settings of [{ mode: "standard" }, {}]) {
      yield* Effect.promise(async () => {
        await assert.rejects(
          call(
            "directorate_configure",
            { action: "write", scope: "global", settings },
            "build",
            "cfg"
          ),
          /is not valid Directorate settings/u
        );
      });
      assert.equal(yield* readText(globalSettings), '{"mode":"deep-audit"}\n');
    }
  })
);

test(
  "settings RPC validates named defaults and filters before publishing a project scope",
  scopedTest(function* namedScopeRpc() {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const dir = repo();
    const file = path.join(dir, ".opencode/directorate.jsonc");
    const { client } = yield* Effect.promise(async () => await harness(dir));
    const rpc = client.rpc(DirectorateRpc);
    const write = present(rpc["write"]);
    const load = present(rpc["settings"]);

    for (const settings of [
      { default_scope: "ghost" },
      { scopes: { branch: { scope: "local" } } },
      { scopes: { ready: { scope: "staged", includeUntracked: true } } },
      { scopes: { draft: { scope: "unstaged", paths: ["../outside"] } } },
    ]) {
      yield* Effect.promise(async () => {
        await assert.rejects(
          write({ scope: "project", settings }),
          /named default|reserved|working-tree|relative to the repository/u
        );
      });
      assert.equal(yield* fs.exists(file), false);
    }

    const input = {
      scope: "project",
      settings: {
        default_scope: "draft",
        scopes: {
          draft: {
            scope: "unstaged",
            paths: ["src/"],
            exclude: ["src/generated"],
            includeUntracked: true,
          },
        },
      },
    } satisfies WriteInput;

    const saved = yield* Effect.promise(async () => await write(input));
    assert.ok("path" in saved);
    assert.equal(saved.path, file);
    const result = yield* Effect.promise(async () => await load(undefined));
    assert.ok("project" in result);
    assert.equal(result.project.profiles?.["standard"]?.default_scope, "draft");
    assert.deepEqual(result.project.profiles?.["standard"]?.scopes["draft"], {
      ...input.settings.scopes.draft,
      paths: ["src"],
    });
  })
);

test(
  "settings write RPC rejects invalid previous and writes when previous is omitted",
  scopedTest(function* validatesWriteIngress() {
    const fs = yield* FileSystem.FileSystem;

    const { client, rpcs } = yield* Effect.promise(
      async () => await harness(repo())
    );

    // The fake client validates the definition it receives before invoking the registered handler.
    assert.equal(rpcs.get(DirectorateRpc.id)?.definition, DirectorateRpc);

    const write = present(client.rpc(DirectorateRpc)["write"]);

    const input = {
      scope: "global",
      settings: { mode: "deep-audit" },
    } satisfies WriteInput;

    yield* Effect.promise(async () => {
      await assert.rejects(
        write({ ...input, previous: { mode: "unsupported" } }),
        {
          message: 'Expected "iterate" | "standard" | "deep-audit"',
        }
      );
    });
    assert.equal(yield* fs.exists(globalSettings), false);

    const saved = yield* Effect.promise(async () => await write(input));

    const expected = {
      effective:
        "profile deep-audit · policy deep-audit · scope branch · panel off · budgets 60 min, panel 90 min, re-check 30 min · profiles: iterate, standard, deep-audit",
      path: globalSettings,
      removed: false,
    } satisfies WriteResult;

    assert.deepEqual(saved, expected);
    assert.equal(
      decodeProfiles(yield* readText(globalSettings)).default_profile,
      "deep-audit"
    );
  })
);

test(
  "settings dialogs do not save unchanged drafts or overwrite changes saved by another client",
  scopedTest(function* protectsConcurrentSettings() {
    const dir = repo();
    const first = yield* Effect.promise(async () => await harness(dir));
    const second = yield* Effect.promise(async () => await harness(dir));
    const write = present(first.client.rpc(DirectorateRpc)["write"]);
    const rpc = second.client.rpc(DirectorateRpc);
    const staleWrite = present(rpc["write"]);

    yield* Effect.promise(
      async () =>
        await write({
          previous: {},
          scope: "global",
          settings: { default_scope: "local" },
        })
    );
    yield* Effect.promise(async () => {
      await assert.rejects(
        staleWrite({
          previous: {},
          scope: "global",
          settings: { budget_minutes: { "deep-audit": 80 } },
        }),
        { message: /changed since this dialog opened/u, type: "rejected" }
      );
    });
    assert.equal(
      decodeProfiles(yield* readText(globalSettings)).profiles?.["standard"]
        ?.default_scope,
      "local"
    );

    const noChanges = tui(
      {
        rpc: () => ({
          ...rpc,
          settings: async (input) => {
            const snapshot = await present(rpc["settings"])(input);
            await runScoped(
              writeText(globalSettings, '{"default_scope":"repository"}\n')
            );

            return snapshot;
          },
        }),
      },
      dir,
      [pick("Global Charter"), pick("Save (no changes)")]
    );

    yield* Effect.promise(noChanges.run);
    assert.equal(noChanges.left(), 0);
    assert.deepEqual(noChanges.alerts, []);
    assert.equal(
      yield* readText(globalSettings),
      '{"default_scope":"repository"}\n'
    );
  })
);

test(
  "settings show keeps an explicit empty lens override but not empty sections",
  scopedTest(function* retainsEmptyLensOverride() {
    const path = yield* Path.Path;
    const dir = repo();
    const { call } = yield* Effect.promise(async () => await harness(dir));

    const cfg = (input: ToolInput) =>
      Effect.promise(
        async () => await call("directorate_configure", input, "build", "cfg")
      );

    yield* cfg({
      action: "write",
      scope: "global",
      settings: { lenses: { disabled: ["ux"] } },
    });
    yield* cfg({
      action: "write",
      scope: "project",
      settings: { budget_minutes: {}, lenses: { disabled: [] }, panel: {} },
    });
    const project = path.join(dir, ".opencode", "directorate.jsonc");
    const saved = decodeProfiles(yield* readText(project));
    assert.deepEqual(saved.profiles?.["standard"]?.lenses.disabled, []);
    const { content } = yield* cfg({ action: "show" });
    assert.match(content, /^Project .*:[\s\S]*"disabled": \[\]/mu);
    assert.match(content, /^Effective: profile standard/mu);
    assert.doesNotMatch(content, /^Effective: .*lenses off/mu);
  })
);

test(
  "the example settings use the built-in deep-audit panel budget",
  scopedTest(function* usesExampleBudget() {
    const path = yield* Path.Path;
    const { call } = yield* Effect.promise(async () => await harness(repo()));

    const example = yield* path.fromFileUrl(
      new URL("../directorate.example.json", import.meta.url)
    );

    yield* writeText(globalSettings, yield* readText(example));

    const { content } = yield* Effect.promise(
      async () =>
        await call("directorate_seal", {
          target: { kind: "local" },
        })
    );

    assert.match(
      content,
      new RegExp(
        `budget ${DEFAULT_BUDGET["deep-audit"] * PANEL_BUDGET_FACTOR} min`,
        "u"
      )
    );
  })
);

test(
  "directorate_configure: validated writes per scope; the project overrides global key by key; seals use the result",
  scopedTest(function* mergesSettingsByScope() {
    const path = yield* Path.Path;
    const dir = repo();

    const { call, hooks, S } = yield* Effect.promise(
      async () => await harness(dir)
    );

    const cfg = async (input: ToolInput) =>
      await call("directorate_configure", input, "build", "cfg");

    yield* Effect.promise(async () => {
      await assert.rejects(
        call("directorate_configure", { action: "show" }),
        /review agents cannot modify Directorate settings/u
      );
    });
    yield* Effect.promise(async () => {
      await assert.rejects(
        cfg({
          action: "write",
          scope: "global",
          settings: { lenses: { disabled: ["auth"] } },
        }),
        /auth|Expected/u,
        "the domain lenses are gone"
      );
    });
    yield* Effect.promise(async () => {
      await assert.rejects(
        cfg({
          action: "write",
          scope: "global",
          settings: { panel: { models: [{ model: "prov/off" }] } },
        }),
        /prov\/off is not an available chat model/u
      );
    });
    yield* Effect.promise(async () => {
      await assert.rejects(
        cfg({
          action: "write",
          scope: "global",
          settings: {
            panel: { models: [{ model: "prov/alpha", variant: "max" }] },
          },
        }),
        /no thinking level "max" \(it has: high, xhigh\)/u
      );
    });
    yield* Effect.promise(async () => {
      await assert.rejects(
        cfg({
          action: "write",
          scope: "global",
          settings: { panel: { models: [{ model: "prov/alpha#high" }] } },
        }),
        /put the thinking level in variant/u
      );
    });

    const contentResult19 = yield* Effect.promise(
      async () =>
        await cfg({
          action: "write",
          scope: "global",
          settings: {
            budget_minutes: { iterate: 12 },
            mode: "iterate",
            panel: {
              enabled: true,
              models: [
                { model: "prov/alpha", variant: "xhigh" },
                { model: "prov/beta" },
              ],
            },
          },
        })
    );

    const g = contentResult19.content;

    assert.ok(g.includes(`Wrote ${globalSettings}`));
    assert.deepEqual(
      decodeProfiles(yield* readText(globalSettings)).profiles?.["iterate"]
        ?.panel.models[0],
      { model: "prov/alpha", variant: "xhigh" }
    );

    const contentResult20 = yield* Effect.promise(
      async () =>
        await cfg({
          action: "write",
          scope: "project",
          settings: {
            lenses: { disabled: ["ux", "docs"] },
            panel: { enabled: false },
          },
        })
    );

    const p = contentResult20.content;

    assert.ok(
      p.startsWith(`Wrote ${path.join(dir, ".opencode", "directorate.jsonc")}:`)
    );
    assert.match(
      p,
      /"disabled": \[\n\s+"ux"[\s\S]*\nEffective settings: profile iterate .*panel off .*12 min.*lenses off ux, docs/u
    );

    const contentResult21 = yield* Effect.promise(
      async () => await cfg({ action: "show", find: "ALP" })
    );

    const shown = contentResult21.content;
    assert.match(shown, /- prov\/alpha \(Alpha\) \[high, xhigh\]/u);
    assert.doesNotMatch(shown, /prov\/beta \(/u);

    // The Liaison sees the settings before it seals.
    const ctx: SessionHookEvent = {
      agent: "directorate_liaison",
      sessionID: S("lead"),
      system: [],
      tools: {},
    };

    yield* Effect.promise(async () => {
      await present(hooks["session.context"])(ctx);
    });
    assert.match(
      present(ctx.system[0]?.text),
      /^\[directorate settings\] profile iterate .*panel off/u
    );

    // Configured mode, budget, and lenses; the project turned the panel off, and a request turns it back on.
    const contentResult22 = yield* Effect.promise(
      async () =>
        await call("directorate_seal", {
          panel: true,
          target: { kind: "local" },
        })
    );

    const out = contentResult22.content;

    assert.match(out, /budget 12 min/u, "a configured budget is used as-is");
    assert.match(out, /Lenses disabled by directorate.jsonc: ux, docs/u);
    assert.match(out, /Directorate Seats \(2\): alpha#xhigh, beta/u);
    const seal = sealOf(out);

    const record = yield* readText(path.join(state, seal, "seal.json")).pipe(
      Effect.map(Schema.decodeUnknownSync(SealJson))
    );

    assert.equal(record.mode, "iterate");

    // The sealed line distinguishes the profile defaults from this run and stays stable across edits.
    const ctxAfter: SessionHookEvent = {
      agent: "directorate_liaison",
      sessionID: S("lead"),
      system: [],
      tools: {},
    };

    yield* Effect.promise(async () => {
      await present(hooks["session.context"])(ctxAfter);
    });
    assert.match(
      present(ctxAfter.system[0]?.text),
      /profile iterate.*panel off.*Sealed run: panel on, budget 12 min/u
    );
    yield* Effect.promise(
      async () =>
        await cfg({
          action: "write",
          scope: "project",
          settings: { mode: "deep-audit" },
        })
    );

    const ctxAfterEdit: SessionHookEvent = {
      agent: "directorate_liaison",
      sessionID: S("lead"),
      system: [],
      tools: {},
    };

    yield* Effect.promise(async () => {
      await present(hooks["session.context"])(ctxAfterEdit);
    });
    assert.equal(ctxAfterEdit.system[0]?.text, ctxAfter.system[0]?.text);
    yield* Effect.promise(
      async () =>
        await cfg({
          action: "write",
          scope: "project",
          settings: {
            lenses: { disabled: ["ux", "docs"] },
            panel: { enabled: false },
          },
        })
    );
    yield* Effect.promise(async () => {
      await assert.rejects(
        call(
          "directorate_ledger_add",
          add(seal, { lens: "ux" }),
          "directorate_auditor",
          "scout"
        ),
        /ux lens is disabled/u
      );
    });
    yield* Effect.promise(async () => {
      await assert.rejects(
        call(
          "directorate_ledger_add",
          add(seal, { lens: "billing" }),
          "directorate_auditor",
          "scout"
        ),
        /Expected "correctness" | "security"/u,
        "only the ten lenses are accepted"
      );
    });
    yield* Effect.promise(
      async () =>
        await call(
          "directorate_ledger_add",
          add(seal),
          "directorate_auditor",
          "scout"
        )
    );

    const contentResult23 = yield* Effect.promise(
      async () =>
        await call("directorate_seal", {
          abandon: true,
          mode: "standard",
          target: { kind: "local" },
        })
    );

    const off = contentResult23.content;

    assert.doesNotMatch(
      off,
      /Directorate Seats \(/u,
      "the project's panel off wins over the global on"
    );
    assert.match(off, /budget 20 min/u);

    // {} removes a scope's file; a broken file is an error the tool names.
    const contentResult24 = yield* Effect.promise(
      async () =>
        await cfg({
          action: "write",
          scope: "global",
          settings: {},
        })
    );

    assert.match(contentResult24.content, /Removed/u);
    yield* writeText(
      path.join(dir, ".opencode", "directorate.jsonc"),
      `{ "mode": "fast" }`
    );
    yield* Effect.promise(async () => {
      await assert.rejects(
        cfg({ action: "show" }),
        /directorate\.jsonc is not valid Directorate settings/u
      );
    });
    yield* writeText(
      path.join(dir, ".opencode", "directorate.jsonc"),
      `{ "lense": { "disabled": ["ux"] } }`
    );
    yield* Effect.promise(async () => {
      await assert.rejects(
        cfg({ action: "show" }),
        /not valid Directorate settings.*lense/su,
        "a misspelled key in a file is an error, not ignored"
      );
    });
  })
);

test(
  "directorate_configure: an unreadable settings file is not a model problem; show names the panel factor",
  scopedTest(function* reportsInvalidSettings() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = repo();
    const { call } = yield* Effect.promise(async () => await harness(dir));
    // Tools are served once boot is over: boot does not read the file written from here on.
    yield* Effect.promise(
      async () =>
        await call("directorate_configure", { action: "show" }, "build", "cfg")
    );
    const project = path.join(dir, ".opencode/directorate.jsonc");
    yield* writeText(project, "{invalid");

    yield* Effect.promise(async () => {
      await assert.rejects(
        call(
          "directorate_configure",
          {
            action: "write",
            scope: "global",
            settings: { mode: "deep-audit" },
          },
          "build",
          "cfg"
        ),
        (error: Error) => {
          assert.match(error.message, /is not valid Directorate settings/u);
          assert.doesNotMatch(error.message, /Look models up/u);

          return true;
        }
      );
    });

    yield* fs.remove(project);

    const { content } = yield* Effect.promise(
      async () =>
        await call("directorate_configure", { action: "show" }, "build", "cfg")
    );

    assert.ok(content.includes(`×${PANEL_BUDGET_FACTOR} for panels`));
  })
);

test(
  "[case:v2-settings-ui-migration] a pre-V2 directorate.jsonc migrates before the TUI wizard opens, keeps its budgets under V2 modes through a save, and its saved iterate default seals the next review",
  scopedTest(function* migratesThroughTheWizard() {
    yield* writeText(
      globalSettings,
      '{"budget_minutes":{"code-quality":15,"full":45},"mode":"code-quality"}\n'
    );

    const dir = repo();
    const h = yield* Effect.promise(async () => await harness(dir));

    // The picker's choices are pinned against scripted dialogs (pure-review/settings-configure.ts).
    const t = tui(h.client, dir, [
      pick("Global Charter"),
      pick("Default profile"),
      pick("iterate"),
      pick("Save"),
    ]);

    yield* Effect.promise(t.run);
    assert.equal(t.left(), 0);
    assert.deepEqual(t.alerts, []);
    const saved = decodeProfiles(yield* readText(globalSettings));
    assert.equal(saved.default_profile, "iterate");
    assert.equal(saved.profiles?.["deep-audit"]?.budget_minutes, 45);
    assert.equal(saved.profiles?.["standard"]?.budget_minutes, 15);

    const { content } = yield* Effect.promise(
      async () =>
        await h.call("directorate_seal", { target: { kind: "local" } })
    );

    const sealed = yield* readText(`${state}/${sealOf(content)}/seal.json`);

    const { budgetMinutes, mode } = Schema.decodeSync(SealJson)(sealed);

    assert.equal(mode, "iterate");
    assert.equal(budgetMinutes, DEFAULT_BUDGET.iterate);
  })
);

test("saving a new file generates all three profiles and one-run overrides leave them intact", async () => {
  const dir = repo();
  const { call, client } = await harness(dir);
  const t = tui(client, dir, [pick("Global Charter"), pick("Save")]);
  await t.run();
  const text = await runScoped(readText(globalSettings));
  const saved = decodeProfiles(text);

  assert.equal(saved.default_profile, "standard");
  assert.deepEqual(Object.keys(saved.profiles ?? {}).toSorted(), [
    "deep-audit",
    "iterate",
    "standard",
  ]);
  const iterate = present(saved.profiles?.["iterate"]);
  assert.match(iterate.description ?? "", /Quick feedback/u);
  assert.match(
    saved.profiles?.["standard"]?.description ?? "",
    /Routine pull requests/u
  );
  assert.match(saved.profiles?.["deep-audit"]?.description ?? "", /High-risk/u);
  assert.equal(iterate.panel.enabled, false);
  assert.equal(iterate.panel.budget_minutes, 15);

  const opened = await call("directorate_seal", {
    profile: "iterate",
    scope: "local",
    panel_models: ["prov/alpha", "prov/beta"],
  });

  const stored = await runScoped(readSealJson(sealOf(opened.content)));

  assert.deepEqual(stored.profile, { name: "iterate", ...iterate });
  assert.deepEqual(stored.panel, ["prov/alpha", "prov/beta"]);
  assert.equal(stored.budgetMinutes, 15);
  assert.equal(await runScoped(readText(globalSettings)), text);
});

test("a named profile freezes before the first prompt and survives a config edit, reload and re-check", async () => {
  const initial = await harness(repo());
  const { S, call, hooks } = initial;

  const profile = {
    description: 'Fast checks for "backend" bug fixes.',
    policy: "iterate",
    default_scope: "backend",
    scopes: { backend: { scope: "local", paths: ["src/a.ts"] } },
    budget_minutes: 14,
    recheck_budget_minutes: 7,
    panel: {
      enabled: false,
      models: [{ model: "prov/beta" }],
      budget_minutes: 22,
    },
    lenses: { disabled: ["performance"] },
  };

  await call(
    "directorate_configure",
    {
      action: "write",
      scope: "global",
      settings: { default_profile: "standard", profiles: { quick: profile } },
    },
    "build"
  );
  const saved = decodeProfiles(await runScoped(readText(globalSettings)));
  assert.deepEqual(Object.keys(saved.profiles ?? {}).toSorted(), [
    "deep-audit",
    "iterate",
    "quick",
    "standard",
  ]);
  await assert.rejects(
    call("directorate_seal", { profile: "missing" }),
    /Unknown review profile/u
  );

  const before: SessionHookEvent = {
    agent: "directorate_liaison",
    sessionID: S("lead"),
    system: [],
    tools: {},
  };

  await present(hooks["session.context"])(before);
  const guide = present(before.system[0]?.text);
  assert.match(guide, /profile standard/u);
  assert.match(guide, /"quick"/u);
  assert.ok(guide.includes(JSON.stringify(profile.description)));
  assert.match(guide, /"deep-audit"/u);

  const opened = await call("directorate_seal", { profile: "quick" });
  const seal = sealOf(opened.content);
  await runScoped(writeText(globalSettings, '{"mode":"deep-audit"}'));
  const stored = await runScoped(readSealJson(seal));
  assert.deepEqual(stored.profile, { name: "quick", ...profile });
  assert.equal(stored.mode, "iterate");
  assert.equal(stored.budgetMinutes, 14);
  assert.deepEqual(
    stored.files.map((file) => file.path),
    ["src/a.ts"]
  );

  const ctx: SessionHookEvent = {
    agent: "directorate_liaison",
    sessionID: S("lead"),
    system: [],
    tools: {},
  };

  await present(hooks["session.context"])(ctx);
  assert.match(
    present(ctx.system[0]?.text),
    /profile quick.*iterate.*performance/u
  );
  assert.doesNotMatch(present(ctx.system[0]?.text), /"deep-audit"/u);
  const restarted = await reload(initial);
  const afterReload: SessionHookEvent = { ...ctx, system: [] };
  await present(restarted.hooks["session.context"])(afterReload);
  assert.equal(afterReload.system[0]?.text, ctx.system[0]?.text);
  await restarted.call("directorate_diff", { seal });
  const report = await restarted.call("directorate_report", { seal });
  assert.match(report.content, /profile: quick/u);
  await assert.rejects(
    restarted.call("directorate_seal", { recheck: seal, profile: "standard" }),
    /re-check/u
  );

  const rechecked = await restarted.call("directorate_seal", { recheck: seal });
  const next = sealOf(rechecked.content);

  const checked = await runScoped(readSealJson(next));
  assert.deepEqual(checked.profile, stored.profile);
  assert.equal(checked.budgetMinutes, 7);
  assert.deepEqual(checked.lensesOff, ["performance"]);
});

test(
  "auto toggles the Liaison's proactive guidance at startup, per project, and live on save without overwriting user agent overrides",
  scopedTest(function* togglesAuto() {
    const path = yield* Path.Path;
    const dir = repo();
    const projectFile = path.join(dir, ".opencode", "directorate.jsonc");

    // Startup with auto: false uses the explicit-only Liaison description.
    yield* writeText(globalSettings, JSON.stringify({ auto: false }));
    const offAtBoot = yield* Effect.promise(async () => await harness(dir));

    const manualDescription =
      present(offAtBoot.agents.get("directorate_liaison")).description ?? "";

    assert.doesNotMatch(manualDescription, /even when The Directorate/iu);
    assert.doesNotMatch(manualDescription, /risky\s+changes/iu);
    assert.match(
      manualDescription,
      /explicitly asks for a Directorate review/u
    );

    // Project auto: true overrides global false on load.
    yield* writeText(projectFile, JSON.stringify({ auto: true }));
    const projectOn = yield* Effect.promise(async () => await harness(dir));

    const proactiveDescription =
      present(projectOn.agents.get("directorate_liaison")).description ?? "";

    assert.match(proactiveDescription, /even when The Directorate/iu);
    assert.match(proactiveDescription, /risky\s+changes/iu);

    // Live toggle via TUI /directorate-configure reloads the Liaison description immediately.
    const t = tui(projectOn.client, dir, [
      pick("Local Jurisdiction (This project)"),
      pick("Auto"),
      pick("Off"),
      pick("Save"),
    ]);

    yield* Effect.promise(t.run);
    assert.equal(t.left(), 0);
    assert.deepEqual(t.alerts, []);
    assert.equal(
      present(projectOn.agents.get("directorate_liaison")).description,
      manualDescription
    );

    // Live toggle back on via directorate_configure tool reloads the proactive description.
    const enabled = yield* Effect.promise(
      async () =>
        await projectOn.call(
          "directorate_configure",
          {
            action: "write",
            scope: "project",
            settings: { auto: true },
          },
          "build",
          "cfg"
        )
    );

    assert.doesNotMatch(enabled.content, /auto off/u);
    assert.equal(
      present(projectOn.agents.get("directorate_liaison")).description,
      proactiveDescription
    );

    // Clearing global and project restores default proactive guidance, while preserving user agent overrides.
    const customAgent: Types.DeepMutable<Agent.Info> = {
      ...Agent.Info.default(Agent.ID.make("directorate_liaison")),
      description: "Custom Liaison description",
      system: "Custom review instructions",
    };

    const customSkill = Skill.Info.make({
      autoinvoke: false,
      content: "Custom lenses",
      id: Skill.ID.make("directorate-lenses"),
      name: Skill.Name.make("Custom lenses"),
      path: Skill.Info.fields.path.make(path.join(dir, "SKILL.md")),
    });

    const overridden = yield* Effect.promise(
      async () =>
        await harness(dir, undefined, undefined, undefined, {
          agent: customAgent,
          skill: customSkill,
        })
    );

    yield* Effect.promise(
      async () =>
        await overridden.call(
          "directorate_configure",
          {
            action: "write",
            scope: "project",
            settings: { auto: false },
          },
          "build",
          "cfg"
        )
    );

    assert.equal(
      present(overridden.agents.get("directorate_liaison")).description,
      "Custom Liaison description"
    );
  })
);
