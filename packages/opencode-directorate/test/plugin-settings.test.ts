// Settings through the plugin: /directorate-configure in the TUI and OpenCode Desktop, and directorate_configure.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  DEFAULT_BUDGET,
  PANEL_BUDGET_FACTOR,
} from "../src/workflow/review/request.ts";
import {
  globalSettings,
  DirectorateRpc,
  harness,
  home,
  present,
  repo,
  runEach,
  sealOf,
} from "./harness.ts";
import type { SessionHookEvent, ToolInput } from "./harness.ts";
import { add, desktop, esc, pick, sealJson, tui } from "./plugin-support.ts";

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

test("/directorate-configure in the TUI: a slash and palette command whose dialogs write directorate.json through the RPC", async () => {
  const dir = repo();
  const { client } = await harness(dir);

  const t = tui(client, dir, [
    pick("Global Charter"),
    pick("Default review scope"),
    pick("local"),
    pick("Default mode"),
    pick("full"),
    pick("Panel by default"),
    pick("On"),
    pick("Directorate Seats (panel models)"),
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
    pick("full"),
    () => "500",
    pick("full"),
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
  await t.run();
  assert.equal(t.left(), 0);
  assert.deepEqual(t.alerts, []);
  assert.match(present(t.toasts[0]?.message), /"500" is not 2–240 minutes/u);
  assert.deepEqual(JSON.parse(readFileSync(globalSettings, "utf-8")), {
    budget_minutes: { full: 45 },
    default_scope: "local",
    lenses: { disabled: ["docs"] },
    mode: "full",
    panel: {
      enabled: true,
      models: [
        { model: "prov/beta" },
        { model: "prov/alpha", variant: "xhigh" },
      ],
    },
  });
  assert.equal(t.toasts[1]?.variant, "success");
  assert.equal(
    present(t.toasts[1]?.message),
    `<Filed/Saved> ${globalSettings}. Effective: mode full · scope local · panel on · panel models prov/beta, prov/alpha#xhigh · budgets full 45 min · lenses off docs.`
  );
});

test("/directorate-configure in OpenCode Desktop: the built GUI bundle runs the same walk through the session's server", async () => {
  const dir = repo();
  const { client } = await harness(dir);

  const d = await desktop(client, { location: { directory: dir } }, [
    (x) => {
      assert.deepEqual(
        (x.options ?? []).map((o) => o.title),
        ["Global Charter", "Local Jurisdiction (This project)"]
      );

      return pick("Local Jurisdiction (This project)")(x);
    },
    pick("Default mode"),
    pick("full"),
    pick("Time budgets"),
    pick("full"),
    (x) => {
      assert.match(
        present(x.description),
        /Type "unset" to fall back to 60, ×1\.5 for panels min/u
      );

      return "30";
    },
    pick("default"),
    () => "unset",
    esc,
    (x) => {
      assert.equal(
        (x.options ?? []).find((o) => o.title === "Save")?.group,
        "File"
      );

      return pick("Save")(x);
    },
  ]);

  assert.equal(d.command.id, "configure");
  assert.deepEqual(d.command.slash, { name: "directorate-configure" });
  await d.command.run();
  assert.equal(d.left(), 0);
  assert.deepEqual(d.alerts, []);
  assert.deepEqual(
    JSON.parse(
      readFileSync(path.join(dir, ".opencode", "directorate.json"), "utf-8")
    ),
    { budget_minutes: { full: 30 }, mode: "full" }
  );
  assert.equal(d.toasts[0]?.variant, "success");
  assert.equal(
    present(d.toasts[0]?.description),
    `<Filed/Saved> ${path.join(dir, ".opencode", "directorate.json")}. Effective: mode full · budgets full 30 min.`
  );

  // The app's select has no disabled options: in the home directory, "Local Jurisdiction (This project)" is left out.
  mkdirSync(home, { recursive: true });
  const h = await harness(home);

  const x = await desktop(h.client, { location: { directory: home } }, [
    (s) => {
      assert.deepEqual(
        (s.options ?? []).map((o) => o.title),
        ["Global Charter"]
      );

      return esc();
    },
  ]);

  await x.command.run();
  assert.equal(x.left(), 0);
});

test("/directorate-configure in the TUI: project over global, a rejected save is shown and fixable, unsaved changes need confirming", async () => {
  const dir = repo();
  const { client } = await harness(dir);
  mkdirSync(path.join(home, ".opencode"), { recursive: true });
  writeFileSync(
    globalSettings,
    JSON.stringify({ lenses: { disabled: ["ux"] }, mode: "code-quality" })
  );
  mkdirSync(path.join(dir, ".opencode"), { recursive: true });
  writeFileSync(
    path.join(dir, ".opencode", "directorate.json"),
    JSON.stringify({ panel: { models: [{ model: "prov/off" }] } })
  );

  const t = tui(client, dir, [
    pick("Local Jurisdiction (This project)"),
    (d) => {
      const by = Object.fromEntries(
        (d.options ?? []).map((o) => [o.title, o.description])
      );

      assert.equal(
        by["Default mode"],
        "unset: code-quality",
        "an unset key shows what it falls back to"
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
    pick("Save"),
  ]);

  await t.run();
  assert.equal(t.left(), 0);
  assert.match(present(t.alerts[0]?.title), /not saved/u);
  assert.match(
    present(t.alerts[0]?.message),
    /prov\/off is not an available chat model/u
  );
  assert.deepEqual(
    JSON.parse(
      readFileSync(path.join(dir, ".opencode", "directorate.json"), "utf-8")
    ),
    { lenses: { disabled: [] } },
    "an empty list still overrides the global one"
  );
  assert.match(
    present(t.toasts[0]?.message),
    /Effective: mode code-quality\.$/u
  );

  // Escape with unsaved changes asks first; keeping them returns to the menu.
  const before = readFileSync(globalSettings, "utf-8");

  const u = tui(client, dir, [
    pick("Global Charter"),
    pick("Default mode"),
    pick("full"),
    esc,
    () => false,
    esc,
    () => true,
  ]);

  await u.run();
  assert.equal(u.left(), 0);
  assert.equal(u.seen.filter((d) => d.kind === "confirm").length, 2);
  assert.equal(
    readFileSync(globalSettings, "utf-8"),
    before,
    "discarded changes are not written"
  );

  // In the home directory the project file would be the global one: there is no project scope.
  mkdirSync(home, { recursive: true });
  const h = await harness(home);

  const x = tui(h.client, home, [
    (d) => {
      assert.equal(
        (d.options ?? []).find(
          (o) => o.title === "Local Jurisdiction (This project)"
        )?.disabled,
        true
      );

      return esc();
    },
  ]);

  await x.run();
  assert.equal(x.left(), 0);
  const { write } = h.client.rpc(DirectorateRpc);
  assert.ok(write);
  await assert.rejects(
    write({ scope: "project", settings: { mode: "full" } }),
    { message: /^No project settings here/u, type: "rejected" }
  );
  assert.equal(
    readFileSync(globalSettings, "utf-8"),
    before,
    "the global file is untouched"
  );

  // A settings file the server cannot read is reported, not edited over.
  writeFileSync(globalSettings, `{ "mode": "fast" }`);
  const b = tui(client, dir, []);
  await b.run();
  assert.match(
    present(b.alerts[0]?.message),
    /directorate\.json is not valid Directorate settings/u
  );
});

test("directorate_configure rejects an invalid other scope before changing global settings", async () => {
  const dir = repo();
  const { call } = await harness(dir);
  mkdirSync(path.join(dir, ".opencode"));
  writeFileSync(path.join(dir, ".opencode/directorate.json"), "{invalid");
  mkdirSync(path.join(home, ".opencode"), { recursive: true });
  writeFileSync(globalSettings, '{"mode":"full"}\n');

  await runEach([{ mode: "default" }, {}], async (settings) => {
    await assert.rejects(
      call(
        "directorate_configure",
        { action: "write", scope: "global", settings },
        "build",
        "cfg"
      ),
      /is not valid Directorate settings/u
    );
    assert.equal(readFileSync(globalSettings, "utf-8"), '{"mode":"full"}\n');
  });
});

test("settings dialogs do not save unchanged drafts or overwrite changes saved by another client", async () => {
  const dir = repo();
  const first = await harness(dir);
  const second = await harness(dir);
  const write = present(first.client.rpc(DirectorateRpc).write);
  const staleWrite = present(second.client.rpc(DirectorateRpc).write);

  await write({
    previous: {},
    scope: "global",
    settings: { default_scope: "local" },
  });
  await assert.rejects(
    staleWrite({
      previous: {},
      scope: "global",
      settings: { budget_minutes: { full: 80 } },
    }),
    { message: /changed since this dialog opened/u, type: "rejected" }
  );
  assert.deepEqual(JSON.parse(readFileSync(globalSettings, "utf-8")), {
    default_scope: "local",
  });

  const noChanges = tui(second.client, dir, [
    pick("Global Charter"),
    (d) => {
      writeFileSync(globalSettings, '{"default_scope":"repository"}\n');

      return pick("Save (no changes)")(d);
    },
  ]);

  await noChanges.run();
  assert.equal(noChanges.left(), 0);
  assert.deepEqual(noChanges.alerts, []);
  assert.equal(
    readFileSync(globalSettings, "utf-8"),
    '{"default_scope":"repository"}\n'
  );
});

test("settings show keeps an explicit empty lens override but not empty sections", async () => {
  const dir = repo();
  const { call } = await harness(dir);

  const cfg = (input: ToolInput) =>
    call("directorate_configure", input, "build", "cfg");

  await cfg({
    action: "write",
    scope: "global",
    settings: { lenses: { disabled: ["ux"] } },
  });
  await cfg({
    action: "write",
    scope: "project",
    settings: { budget_minutes: {}, lenses: { disabled: [] }, panel: {} },
  });
  const project = path.join(dir, ".opencode", "directorate.json");
  assert.deepEqual(JSON.parse(readFileSync(project, "utf-8")), {
    lenses: { disabled: [] },
  });
  const { content } = await cfg({ action: "show" });
  assert.match(
    content,
    /^Project .*:\s+```json\n\{\n\s+"lenses": \{\n\s+"disabled": \[\]/mu
  );
  assert.match(content, /^Effective: Directorate defaults\.$/mu);
});

test("the example settings use the built-in full panel budget", async () => {
  const { call } = await harness(repo());
  mkdirSync(path.dirname(globalSettings), { recursive: true });
  writeFileSync(
    globalSettings,
    readFileSync(new URL("../directorate.example.json", import.meta.url))
  );

  const { content } = await call("directorate_seal", {
    target: { kind: "local" },
  });

  assert.match(
    content,
    new RegExp(`budget ${DEFAULT_BUDGET.full * PANEL_BUDGET_FACTOR} min`, "u")
  );
});

test("directorate_configure: validated writes per scope; the project overrides global key by key; seals use the result", async () => {
  const dir = repo();
  const { call, hooks, S } = await harness(dir);

  const cfg = (input: ToolInput) =>
    call("directorate_configure", input, "build", "cfg");

  await assert.rejects(
    call("directorate_configure", { action: "show" }),
    /review agents cannot modify Directorate settings/u
  );
  await assert.rejects(
    cfg({
      action: "write",
      scope: "global",
      settings: { lenses: { disabled: ["auth"] } },
    }),
    /auth|Expected/u,
    "the domain lenses are gone"
  );
  await assert.rejects(
    cfg({
      action: "write",
      scope: "global",
      settings: { panel: { models: [{ model: "prov/off" }] } },
    }),
    /prov\/off is not an available chat model/u
  );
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
  await assert.rejects(
    cfg({
      action: "write",
      scope: "global",
      settings: { panel: { models: [{ model: "prov/alpha#high" }] } },
    }),
    /put the thinking level in variant/u
  );

  const contentResult19 = await cfg({
    action: "write",
    scope: "global",
    settings: {
      budget_minutes: { "code-quality": 12 },
      mode: "code-quality",
      panel: {
        enabled: true,
        models: [
          { model: "prov/alpha", variant: "xhigh" },
          { model: "prov/beta" },
        ],
      },
    },
  });

  const g = contentResult19.content;

  assert.ok(g.includes(`Wrote ${globalSettings}`));
  assert.deepEqual(
    JSON.parse(readFileSync(globalSettings, "utf-8")).panel.models[0],
    { model: "prov/alpha", variant: "xhigh" }
  );

  const contentResult20 = await cfg({
    action: "write",
    scope: "project",
    settings: {
      lenses: { disabled: ["ux", "docs"] },
      panel: { enabled: false },
    },
  });

  const p = contentResult20.content;

  assert.ok(
    p.startsWith(`Wrote ${path.join(dir, ".opencode", "directorate.json")}:`)
  );
  assert.match(
    p,
    /"disabled": \[\n\s+"ux"[\s\S]*\nEffective settings: mode code-quality · panel off · panel models prov\/alpha#xhigh, prov\/beta · budgets code-quality 12 min · lenses off ux, docs/u
  );
  const contentResult21 = await cfg({ action: "show", find: "ALP" });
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

  await present(hooks["session.context"])(ctx);
  assert.match(
    present(ctx.system[0]?.text),
    /^\[directorate settings\] mode code-quality · panel off/u
  );

  // Configured mode, budget, and lenses; the project turned the panel off, and a request turns it back on.
  const contentResult22 = await call("directorate_seal", {
    panel: true,
    target: { kind: "local" },
  });

  const out = contentResult22.content;

  assert.match(out, /budget 12 min/u, "a configured budget is used as-is");
  assert.match(out, /Lenses disabled by directorate.json: ux, docs/u);
  assert.match(out, /Directorate Seats \(2\): alpha#xhigh, beta/u);
  const seal = sealOf(out);
  assert.equal(sealJson(seal).mode, "code-quality");

  // The settings system line stays identical after sealing—even if directorate.json changes mid-review—so the KV-cache prefix holds.
  const ctxAfter: SessionHookEvent = {
    agent: "directorate_liaison",
    sessionID: S("lead"),
    system: [],
    tools: {},
  };

  await present(hooks["session.context"])(ctxAfter);
  assert.equal(ctxAfter.system[0]?.text, ctx.system[0]?.text);
  await cfg({
    action: "write",
    scope: "project",
    settings: { mode: "full" },
  });

  const ctxAfterEdit: SessionHookEvent = {
    agent: "directorate_liaison",
    sessionID: S("lead"),
    system: [],
    tools: {},
  };

  await present(hooks["session.context"])(ctxAfterEdit);
  assert.equal(ctxAfterEdit.system[0]?.text, ctx.system[0]?.text);
  await cfg({
    action: "write",
    scope: "project",
    settings: {
      lenses: { disabled: ["ux", "docs"] },
      panel: { enabled: false },
    },
  });
  await assert.rejects(
    call(
      "directorate_ledger_add",
      add(seal, { lens: "ux" }),
      "directorate_auditor",
      "scout"
    ),
    /ux lens is disabled/u
  );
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
  await call(
    "directorate_ledger_add",
    add(seal),
    "directorate_auditor",
    "scout"
  );

  const contentResult23 = await call("directorate_seal", {
    abandon: true,
    mode: "default",
    target: { kind: "local" },
  });

  const off = contentResult23.content;

  assert.doesNotMatch(
    off,
    /Directorate Seats \(/u,
    "the project's panel off wins over the global on"
  );
  assert.match(off, /budget 20 min/u);

  // {} removes a scope's file; a broken file is an error the tool names.
  const contentResult24 = await cfg({
    action: "write",
    scope: "global",
    settings: {},
  });

  assert.match(contentResult24.content, /Removed/u);
  writeFileSync(
    path.join(dir, ".opencode", "directorate.json"),
    `{ "mode": "fast" }`
  );
  await assert.rejects(
    cfg({ action: "show" }),
    /directorate\.json is not valid Directorate settings/u
  );
  writeFileSync(
    path.join(dir, ".opencode", "directorate.json"),
    `{ "lense": { "disabled": ["ux"] } }`
  );
  await assert.rejects(
    cfg({ action: "show" }),
    /not valid Directorate settings.*lense/su,
    "a misspelled key in a file is an error, not ignored"
  );
});

test("directorate_configure: an unreadable settings file is not a model problem; show names the panel factor", async () => {
  const dir = repo();
  const { call } = await harness(dir);
  mkdirSync(path.join(dir, ".opencode"));
  writeFileSync(path.join(dir, ".opencode/directorate.json"), "{invalid");

  await assert.rejects(
    call(
      "directorate_configure",
      { action: "write", scope: "global", settings: { mode: "full" } },
      "build",
      "cfg"
    ),
    (error: Error) => {
      assert.match(error.message, /is not valid Directorate settings/u);
      assert.doesNotMatch(error.message, /Look models up/u);

      return true;
    }
  );

  rmSync(path.join(dir, ".opencode/directorate.json"));

  const { content } = await call(
    "directorate_configure",
    { action: "show" },
    "build",
    "cfg"
  );

  assert.ok(content.includes(`×${PANEL_BUDGET_FACTOR} for panels`));
});
