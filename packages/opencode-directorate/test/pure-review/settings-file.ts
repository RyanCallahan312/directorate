import { test } from "bun:test";
// directorate.json's pure functions: how two files merge, how a request resolves over them, how settings read in one
// line, and when two settings are the same or none at all.
import assert from "node:assert/strict";

import { Schema } from "effect";

import { DEFAULT_PANEL } from "../../src/dispatch/seat.ts";
import { DEFAULT_MODE } from "../../src/review/request.ts";
import {
  autoEnabled,
  builtInProfile,
  ProfileSchema,
  SettingsSchema,
  defaultProfile,
  describe,
  expandProject,
  hasProfiles,
  isUnset,
  merge,
  normalizeSettings,
  profileSettings,
  profilesOf,
  resolve,
  selectProfile,
  sameSettings,
} from "../../src/settings/file.ts";
import type { Settings } from "../../src/settings/file.ts";

test("project profiles replace whole definitions and leave other names available", () => {
  const original = ProfileSchema.make({
    ...builtInProfile("standard"),
    default_scope: "backend",
    scopes: { backend: { scope: "local" } },
  });

  const global = SettingsSchema.make({
    default_profile: "release",
    profiles: { release: original, backup: original },
  });

  const replacement = {
    ...builtInProfile("iterate"),
    description: "Quick release check",
  };

  const effective = merge(global, { profiles: { release: replacement } });

  assert.deepEqual(selectProfile(effective), {
    name: "release",
    ...replacement,
  });
  assert.deepEqual(selectProfile(effective, "backup"), {
    name: "backup",
    ...original,
  });
  assert.equal(selectProfile(effective, "unknown"), undefined);
  const { description: _, ...legacy } = replacement;
  assert.match(
    selectProfile({ profiles: { old: legacy } }, "old")?.description ?? "",
    /Quick feedback/u
  );
});

test("profile files require complete, self-contained settings", () => {
  const valid = Schema.is(SettingsSchema);
  const p = builtInProfile("standard");

  assert.equal(valid({ profiles: { quick: { policy: "iterate" } } }), false);
  assert.equal(valid({ profiles: { "bad name": p } }), false);

  for (const description of ["  ", "line\nbreak", "x".repeat(401)]) {
    assert.equal(valid({ profiles: { quick: { ...p, description } } }), false);
  }

  assert.equal(
    valid({ profiles: { quick: p }, default_profile: "missing" }),
    false
  );
  assert.equal(valid({ profiles: { quick: p }, mode: "iterate" }), false);
  assert.equal(valid({ profiles: { quick: p }, auto: false }), true);
  assert.equal(valid({ auto: false }), true);
  assert.equal(
    valid({ profiles: { quick: { ...p, default_scope: "missing" } } }),
    false
  );
});

test("normalization removes empty model drafts but retains explicit panel-off and lens-clear overrides in canonical order", () => {
  const draft = normalizeSettings({
    budget_minutes: {},
    lenses: { disabled: [] },
    mode: "deep-audit",
    panel: { enabled: false, models: [] },
  });

  assert.equal(
    JSON.stringify(draft),
    '{"lenses":{"disabled":[]},"mode":"deep-audit","panel":{"enabled":false}}'
  );
  assert.deepEqual(normalizeSettings(draft), draft);
});

test("omitted project preferences inherit the global file before review defaults", () => {
  const project = normalizeSettings({ budget_minutes: {}, panel: {} });

  assert.equal(JSON.stringify(project), "{}");
  assert.equal(
    selectProfile(merge({ mode: "deep-audit" }, project))?.policy,
    "deep-audit"
  );
  assert.equal(selectProfile(merge({}, project))?.policy, DEFAULT_MODE);
});

test("merge: the project's keys override the global ones, key by key within each section", () => {
  const cases: [string, Settings, Settings, Settings][] = [
    ["both empty", {}, {}, {}],
    ["global only", { mode: "deep-audit" }, {}, { mode: "deep-audit" }],
    ["project only", {}, { mode: "deep-audit" }, { mode: "deep-audit" }],
    [
      "a top-level key",
      { default_scope: "local", mode: "deep-audit" },
      { mode: "standard" },
      { default_scope: "local", mode: "standard" },
    ],
    [
      "budgets per mode",
      { budget_minutes: { "deep-audit": 60, standard: 10 } },
      { budget_minutes: { "deep-audit": 30 } },
      { budget_minutes: { "deep-audit": 30, standard: 10 } },
    ],
    [
      "panel keys",
      { panel: { enabled: true, models: [{ model: "p/a" }] } },
      { panel: { models: [{ model: "p/b", variant: "high" }] } },
      {
        panel: { enabled: true, models: [{ model: "p/b", variant: "high" }] },
      },
    ],
    [
      "an empty disabled-lens list still overrides",
      { lenses: { disabled: ["ux"] } },
      { lenses: { disabled: [] } },
      { lenses: { disabled: [] } },
    ],
  ];

  for (const [name, global, project, merged] of cases) {
    assert.deepEqual(merge(global, project), merged, name);
  }
});

test("resolve: the request over the project over the global file over Directorate defaults", () => {
  const global: Settings = {
    budget_minutes: { "deep-audit": 90, standard: 20 },
    mode: "deep-audit",
    panel: { enabled: true },
  };

  const project: Settings = {
    lenses: { disabled: ["docs"] },
    mode: "iterate",
    panel: { models: [{ model: "p/a", variant: "high" }] },
  };

  const cases: [
    string,
    Settings,
    Parameters<typeof resolve>[1] & Pick<Settings, "mode">,
    ReturnType<typeof resolve>,
  ][] = [
    [
      "nothing set: defaults",
      {},
      {},
      {
        budgetMinutes: 20,
        lensesOff: undefined,
        mode: DEFAULT_MODE,
        panel: undefined,
      },
    ],
    [
      "global alone",
      merge(global, {}),
      {},
      {
        budgetMinutes: 90,
        lensesOff: undefined,
        mode: "deep-audit",
        panel: DEFAULT_PANEL,
      },
    ],
    [
      "project over global",
      merge(global, project),
      {},
      {
        budgetMinutes: 15,
        lensesOff: ["docs"],
        mode: "iterate",
        panel: ["p/a#high"],
      },
    ],
    [
      "request over both",
      merge(global, project),
      {
        budgetMinutes: 5,
        mode: "standard",
        panel: false,
      },
      {
        budgetMinutes: 5,
        lensesOff: ["docs"],
        mode: "standard",
        panel: undefined,
      },
    ],
    [
      "requested mode picks its configured budget",
      merge(global, project),
      { mode: "standard" },
      {
        budgetMinutes: 20,
        lensesOff: ["docs"],
        mode: "standard",
        panel: ["p/a#high"],
      },
    ],
    [
      "requested panel models over configured ones, even with the panel off",
      merge(global, project),
      { panel: false, panelModels: ["p/z"] },
      {
        budgetMinutes: 15,
        lensesOff: ["docs"],
        mode: "iterate",
        panel: ["p/z"],
      },
    ],
    [
      "an empty disabled-lens list turns nothing off",
      { lenses: { disabled: [] } },
      {},
      {
        budgetMinutes: 20,
        lensesOff: undefined,
        mode: DEFAULT_MODE,
        panel: undefined,
      },
    ],
  ];

  for (const [name, settings, input, resolved] of cases) {
    const selected = selectProfile(settings, input.mode);
    assert.ok(selected);
    assert.deepEqual(resolve(selected, input), resolved, name);
  }
});

test("expanding flat files into profiles changes no effective profile, including custom global ones a project reaches", () => {
  const files = [
    {},
    { mode: "iterate" },
    { default_scope: "local", lenses: { disabled: ["ux"] } },
    { lenses: { disabled: [] }, panel: { enabled: true } },
    { panel: { enabled: false, models: [{ model: "p/a", variant: "high" }] } },
    {
      budget_minutes: { "deep-audit": 10, iterate: 3, standard: 5 },
      mode: "deep-audit",
    },
    { budget_minutes: { standard: 45 }, panel: { models: [{ model: "p/b" }] } },
    {
      default_scope: "backend",
      scopes: { backend: { scope: "local", paths: ["src"] } },
    },
    {
      default_profile: "release",
      profiles: { release: builtInProfile("iterate") },
    },
  ] satisfies Settings[];

  for (const global of files) {
    for (const project of files) {
      const before = merge(global, project);
      const base = profileSettings(global);

      const expanded = hasProfiles(project)
        ? project
        : expandProject(project, base);

      const label = `${JSON.stringify(global)} under ${JSON.stringify(project)}`;

      for (const after of [merge(base, project), merge(base, expanded)]) {
        assert.equal(defaultProfile(after), defaultProfile(before), label);
        assert.deepEqual(profilesOf(after), profilesOf(before), label);
      }
    }
  }
});

test("describe: one line of what is set, or nothing", () => {
  const cases: [Settings, string | undefined][] = [
    [{}, undefined],
    [{ budget_minutes: {}, panel: {} }, undefined],
    [{ lenses: { disabled: [] } }, undefined],
    [{ panel: { enabled: false } }, "panel off"],
    [
      {
        budget_minutes: { "deep-audit": 30, standard: 10 },
        default_scope: "local",
        lenses: { disabled: ["ux", "docs"] },
        mode: "deep-audit",
        panel: { enabled: true, models: [{ model: "p/a", variant: "x" }] },
      },
      "mode deep-audit · scope local · panel on · panel models p/a#x · budgets deep-audit 30 min, standard 10 min · lenses off ux, docs",
    ],
  ];

  for (const [settings, line] of cases) {
    assert.equal(describe(settings), line, JSON.stringify(settings));
  }
});

test("sameSettings and isUnset ignore empty sections but not an explicit empty lens list", () => {
  const same: [Settings, Settings, boolean][] = [
    [{}, {}, true],
    [{}, { panel: {} }, true],
    [{ budget_minutes: {} }, { lenses: {} }, true],
    [{}, { lenses: { disabled: [] } }, false],
    [{ mode: "deep-audit" }, { mode: "deep-audit" }, true],
    [{ mode: "deep-audit" }, { mode: "standard" }, false],
    [
      { panel: { models: [{ model: "p/a" }, { model: "p/b" }] } },
      { panel: { models: [{ model: "p/b" }, { model: "p/a" }] } },
      false,
    ],
  ];

  for (const [a, b, expected] of same) {
    assert.equal(
      sameSettings(a, b),
      expected,
      `${JSON.stringify(a)} vs ${JSON.stringify(b)}`
    );
  }

  const unset: [Settings, boolean][] = [
    [{}, true],
    [{ panel: {} }, true],
    [{ budget_minutes: {}, lenses: {} }, true],
    [{ lenses: { disabled: [] } }, false],
    [{ panel: { enabled: false } }, false],
  ];

  for (const [settings, expected] of unset) {
    assert.equal(isUnset(settings), expected, JSON.stringify(settings));
  }
});

test("auto defaults on, merges project over global, and survives normalization and profile expansion", () => {
  assert.equal(autoEnabled({}), true);
  assert.equal(autoEnabled({ auto: true }), true);
  assert.equal(autoEnabled({ auto: false }), false);

  assert.equal(autoEnabled(merge({ auto: false }, {})), false);
  assert.equal(autoEnabled(merge({ auto: false }, { auto: true })), true);
  assert.equal(
    autoEnabled(merge(profileSettings({ auto: true }), { auto: false })),
    false
  );
  assert.equal(
    autoEnabled(
      merge(
        profileSettings({ auto: false }),
        profileSettings({ mode: "iterate" })
      )
    ),
    false
  );

  assert.equal(isUnset({ auto: false }), false);
  assert.equal(isUnset({ auto: true }), false);
  assert.equal(sameSettings({}, { auto: true }), false);
  assert.equal(sameSettings({}, { auto: false }), false);
  assert.deepEqual(normalizeSettings({ auto: false }), { auto: false });

  const profiled = profileSettings({
    auto: false,
    mode: "iterate",
  });

  assert.equal(profiled.auto, false);
  assert.equal(describe({ auto: false }), "auto off");
  assert.match(describe(profiled) ?? "", /· auto off$/u);
  assert.doesNotMatch(
    describe(profileSettings({ mode: "iterate" })) ?? "",
    /auto (?:on|off)/u
  );

  const expanded = expandProject(
    { auto: false, mode: "iterate" },
    profileSettings({ auto: true })
  );

  assert.equal(expanded.auto, false);

  const inherited = expandProject(
    { mode: "iterate" },
    profileSettings({ auto: false })
  );

  assert.equal(inherited.auto, undefined);
});
