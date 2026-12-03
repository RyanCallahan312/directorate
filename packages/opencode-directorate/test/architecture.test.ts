// Guardrails for ARCHITECTURE.md: the GUI bundle stays effect-only, every slice entry loads on its own, imports follow
// the bands, and the Layout manifests list exactly src/'s modules and primitives.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { Schema } from "effect";

import {
  controlFixtures,
  exportUsage,
  testOnlyExports,
  unusedExports,
} from "./architecture-exports.ts";
import type { ExportUsage } from "./architecture-exports.ts";
import {
  boundaryExportObservations,
  checkBoundaries,
  checkLayout,
  entryOf,
  LAYOUT,
  ROOT_MODULES,
  RULES,
  scanModule,
  scanTree,
  TOP_SLICES,
  valueClosure,
  withArchitectureProject,
} from "./architecture-graph.ts";
import type { ImportRef, Module } from "./architecture-graph.ts";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));

const srcRoot = path.join(packageRoot, "src");

const builtGui = path.join(packageRoot, "dist", "gui-experimental.cjs");

const architectureDoc = path.join(packageRoot, "ARCHITECTURE.md");

const graph = scanTree(srcRoot);

// ---------------------------------------------------------------------------
// The scanner

test("the scanner tells value imports from type-only imports", () => {
  const scanned = scanModule(
    "feature/ledger/ledger.ts",
    [
      'import { Effect } from "effect";',
      'import type { Seal } from "../../seal/record.ts";',
      "import {",
      "  type Entry,",
      "  type Verdict,",
      '} from "./entry.ts";',
      'import { decide, type Rule } from "./decide.ts";',
      'import * as Platform from "../../platform/platform.ts";',
      'export { gates } from "../report/gates.ts";',
      'export type { Window } from "../../workflow/review/window.ts";',
      'import "./side-effect.ts";',
      'const later = () => import("./later.ts");',
      'export * from "./everything.ts";',
    ].join("\n")
  );

  assert.deepEqual(
    scanned.imports.map((i) => [i.target, i.local, i.typeOnly]),
    [
      ["effect", false, false],
      ["seal/record.ts", true, true],
      ["feature/ledger/entry.ts", true, true],
      ["feature/ledger/decide.ts", true, false],
      ["platform/platform.ts", true, false],
      ["feature/report/gates.ts", true, false],
      ["workflow/review/window.ts", true, true],
      ["feature/ledger/everything.ts", true, false],
      ["feature/ledger/side-effect.ts", true, false],
      ["feature/ledger/later.ts", true, false],
    ]
  );

  assert.equal(scanned.exportsStar, true);
  assert.deepEqual(scanned.namespaceExports, []);
});

test("the scanner finds namespace imports a module re-exports", () => {
  const scanned = scanModule(
    "seal/seal.ts",
    [
      'import * as Capture from "./capture.ts";',
      'import type * as Views from "./views.ts";',
      'import * as Ends from "./ends.ts";',
      'import { Sessions } from "./sessions.ts";',
      "export {",
      "  Capture,",
      "  type Views as ReadViews,",
      "  Sessions,",
      "};",
      'export { Ends } from "./elsewhere.ts";',
    ].join("\n")
  );

  assert.equal(scanned.exportsStar, false);
  assert.deepEqual(scanned.namespaceExports, ["Capture", "Views"]);
});

test("the scanner finds the imports src/ has today", () => {
  const gui = graph.find((m) => m.path === "gui.ts");

  assert.ok(gui, "src/gui.ts was not scanned");

  assert.deepEqual(
    gui.imports.map((i) => [i.target, i.typeOnly]),
    [
      ["@opencode/plugin/gui", false],
      ["@opencode/plugin/gui", true],
      ["feature/settings/configure-client.ts", false],
      ["feature/settings/configure-flow.ts", true],
      ["rpc.ts", false],
    ]
  );
});

// ---------------------------------------------------------------------------
// The checker on in-memory graphs

const value = (target: string): ImportRef => ({
  local: !target.includes(":") && target.endsWith(".ts"),
  target,
  typeOnly: false,
});

const typeOnly = (target: string): ImportRef => ({
  local: true,
  target,
  typeOnly: true,
});

const mod = (modulePath: string, ...imports: ImportRef[]): Module => ({
  exportsStar: false,
  imports,
  namespaceExports: [],
  path: modulePath,
});

/** Modules every in-memory graph can import, so only the edge under test can break a rule. */
const layout = [
  mod("platform/platform.ts"),
  mod("platform/stored.ts"),
  mod("platform/git.ts"),
  mod("records/records.ts"),
  mod("seal/seal.ts"),
  mod("seal/record.ts"),
  mod("seal/capture.ts"),
  mod("feature/agents/agents.ts"),
  mod("feature/agents/agent.ts"),
  mod("feature/dispatch/dispatch.ts"),
  mod("feature/dispatch/lifecycle.ts"),
  mod("feature/dispatch/events.ts"),
  mod("feature/ledger/ledger.ts"),
  mod("feature/settings/rpc.ts"),
  mod("workflow/review/review.ts"),
  mod("workflow/review/window.ts"),
  mod("workflow/review/bureau.ts"),
  mod("workflow/ship/ship.ts"),
];

/** The layout with the given modules replacing their namesakes. */
const withModules = (...modules: Module[]) => [
  ...layout.filter((m) => !modules.some((n) => n.path === m.path)),
  ...modules,
];

const check = (...modules: Module[]) =>
  checkBoundaries(withModules(...modules), RULES);

test("the checker passes a legal workflow -> feature -> seal -> platform chain", () => {
  assert.deepEqual(
    check(
      mod(
        "workflow/ship/ship.ts",
        value("workflow/review/review.ts"),
        value("workflow/ship/state.ts")
      ),
      mod("workflow/ship/state.ts", value("effect")),
      mod(
        "workflow/review/review.ts",
        value("feature/dispatch/dispatch.ts"),
        value("workflow/review/bureau.ts"),
        value("feature/agents/agent.ts")
      ),
      mod(
        "feature/dispatch/dispatch.ts",
        value("seal/seal.ts"),
        value("feature/dispatch/events.ts"),
        value("@opencode/plugin/effect")
      ),
      mod(
        "seal/seal.ts",
        value("platform/platform.ts"),
        value("seal/capture.ts")
      ),
      mod(
        "seal/record.ts",
        value("workflow/review/window.ts"),
        value("effect/Schema")
      ),
      mod("platform/platform.ts", value("platform/git.ts"), value("node:fs")),
      mod("index.ts", value("workflow/ship/ship.ts"), value("seal/record.ts")),
      mod("gui.ts", value("feature/settings/rpc.ts"), value("rpc.ts")),
      mod("rpc.ts", value("feature/settings/rpc.ts")),
      mod("feature/settings/rpc.ts", value("@opencode/plugin/rpc"))
    ),
    []
  );
});

test("the checker rejects a primitive importing an entry or a host package", () => {
  assert.deepEqual(
    check(
      mod("seal/record.ts", value("seal/seal.ts")),
      mod("feature/agents/agent.ts", value("@opencode/plugin/effect"))
    ),
    [
      "seal/record.ts -> seal/seal.ts: a primitive module may import only effect and other primitive modules",
      "feature/agents/agent.ts -> @opencode/plugin/effect: a primitive module may import only effect and other primitive modules",
    ]
  );
});

test("the checker rejects a feature importing a sibling feature's entry", () => {
  assert.deepEqual(
    check(
      mod("feature/ledger/ledger.ts", value("feature/dispatch/dispatch.ts"))
    ),
    [
      "feature/ledger/ledger.ts -> feature/dispatch/dispatch.ts: feature/dispatch is in the same band as feature/ledger (features are siblings)",
    ]
  );
});

test("the checker rejects a lower band importing a higher entry", () => {
  assert.deepEqual(
    check(
      mod("seal/seal.ts", typeOnly("feature/dispatch/dispatch.ts")),
      mod("workflow/review/review.ts", value("workflow/ship/ship.ts"))
    ),
    [
      "seal/seal.ts -> feature/dispatch/dispatch.ts: feature/dispatch is in a higher band than seal",
      "workflow/review/review.ts -> workflow/ship/ship.ts: workflow/ship is in a higher band than workflow/review",
    ]
  );
});

test("the checker rejects importing another slice's internal module", () => {
  assert.deepEqual(
    check(
      mod("workflow/review/review.ts", value("feature/dispatch/events.ts")),
      mod("index.ts", value("seal/capture.ts"))
    ),
    [
      "workflow/review/review.ts -> feature/dispatch/events.ts: internal to feature/dispatch: import its entry or a primitive instead",
      "index.ts -> seal/capture.ts: index.ts may import only slice entries and primitive modules",
    ]
  );
});

test("the checker rejects a value cycle and passes a type-only one", () => {
  assert.deepEqual(
    check(
      mod("seal/record.ts", value("workflow/review/window.ts")),
      mod("workflow/review/window.ts", value("seal/record.ts"))
    ),
    [
      "seal/record.ts -> workflow/review/window.ts: value-import cycle seal/record.ts -> workflow/review/window.ts -> seal/record.ts",
    ]
  );

  assert.deepEqual(
    check(
      mod("seal/record.ts", value("workflow/review/window.ts")),
      mod("workflow/review/window.ts", typeOnly("seal/record.ts"))
    ),
    []
  );
});

test("the checker rejects package-entry, placement, and export * mistakes", () => {
  assert.deepEqual(
    check(
      mod("tui.ts", value("feature/settings/settings.ts")),
      mod("feature/settings/settings.ts", value("rpc.ts")),
      { ...mod("seal/seal.ts"), exportsStar: true },
      { ...mod("feature/ledger/ledger.ts"), namespaceExports: ["Entry"] },
      mod("feature/stray.ts"),
      mod("leftover.ts"),
      mod("workflow/audit/audit.ts", value("seal/missing.ts")),
      mod("rpc.ts")
    ),
    [
      "tui.ts -> feature/settings/settings.ts: tui.ts may import only primitive modules",
      "feature/settings/settings.ts -> rpc.ts: a slice module may not import a package entry",
      "seal/seal.ts: export * in a slice module; export selected names",
      "feature/ledger/ledger.ts: re-exports namespace Entry in a slice module; export selected names",
      "feature/stray.ts: not inside a slice directory (platform/, records/, seal/, feature/<name>/, workflow/<name>/)",
      "leftover.ts: not a root module; move it into its slice",
      "workflow/audit/audit.ts: slice workflow/audit has no band; add layout/workflow/audit.json",
      "workflow/audit/audit.ts -> seal/missing.ts: no such module under src/",
    ]
  );
});

test("index.ts builds on composition.ts, which composes slice entries and nothing else reaches", () => {
  assert.deepEqual(
    check(
      mod("index.ts", value("composition.ts"), value("records/records.ts")),
      mod(
        "composition.ts",
        value("records/records.ts"),
        value("platform/platform.ts"),
        value("feature/settings/rpc.ts")
      )
    ),
    []
  );

  assert.deepEqual(
    check(
      mod("index.ts"),
      mod("composition.ts", value("index.ts"), value("seal/capture.ts")),
      mod("tui.ts", value("composition.ts")),
      mod("feature/ledger/ledger.ts", value("composition.ts"))
    ),
    [
      "composition.ts -> index.ts: composition.ts may import only slice entries and primitive modules",
      "composition.ts -> seal/capture.ts: composition.ts may import only slice entries and primitive modules",
      "tui.ts -> composition.ts: tui.ts may import only primitive modules",
      "feature/ledger/ledger.ts -> composition.ts: a slice module may not import a package entry",
    ]
  );
});

test("the scanner counts export type * and export type * as as export *", () => {
  for (const line of [
    'export type * from "./views.ts";',
    'export type * as Views from "./views.ts";',
  ]) {
    const scanned = scanModule("seal/seal.ts", line);

    assert.equal(scanned.exportsStar, true, line);
    assert.deepEqual(
      scanned.imports.map((i) => [i.target, i.typeOnly]),
      [["seal/views.ts", true]],
      line
    );
    assert.deepEqual(check(scanned, mod("seal/views.ts")), [
      "seal/seal.ts: export * in a slice module; export selected names",
    ]);
  }
});

test("a module directly in src/ other than the root modules breaks no import rule but is reported", () => {
  assert.deepEqual(
    check(
      mod("seal/record.ts", value("model.ts")),
      mod("model.ts", value("seal/capture.ts"), value("node:fs"))
    ),
    ["model.ts: not a root module; move it into its slice"]
  );
});

// ---------------------------------------------------------------------------
// src/ today

test("src/ matches the Layout manifests and follows the import boundaries", () => {
  const violations = checkLayout(graph, LAYOUT, () =>
    readFileSync(architectureDoc, "utf-8")
  );

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("the only files directly in src/ are the root modules and AGENTS.md", () => {
  const extra = readdirSync(srcRoot, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name !== "AGENTS.md" &&
        !ROOT_MODULES.includes(entry.name)
    )
    .map(
      (entry) =>
        `src/${entry.name} is not a root module (${ROOT_MODULES.join(", ")}); move it into its slice`
    );

  assert.deepEqual(extra, []);
});

test("G8 resolves direct and transitive aliases before comparing boundary export names", () => {
  const fixtureRoot = path.join(
    packageRoot,
    "test",
    "architecture-fixtures",
    "export-collisions"
  );

  const fixture = scanTree(fixtureRoot);
  const rules = { ...RULES, primitives: ["platform/shared.ts"] };
  const beta = "feature/beta/beta.ts";
  const alpha = "feature/alpha/alpha.ts";

  withArchitectureProject(packageRoot, (project) => {
    const observe = (modules: readonly Module[]) =>
      boundaryExportObservations(project, fixtureRoot, modules, rules);

    // Two host defaults, private module names and repeated aliases of one symbol are fine.
    assert.deepEqual(
      observe(fixture.filter((module) => module.path !== beta)),
      []
    );

    assert.deepEqual(
      observe(fixture).map(({ boundaries, file, gate, name }) => ({
        boundaries,
        file,
        gate,
        name,
      })),
      ["BoundaryType", "boundaryName"].flatMap((name) => [
        {
          boundaries: [
            alpha,
            "index.ts",
            "platform/platform.ts",
            "platform/shared.ts",
          ],
          file: "src/platform/shared.ts",
          gate: "G8",
          name,
        },
        { boundaries: [beta], file: `src/${beta}`, gate: "G8", name },
      ])
    );

    assert.deepEqual(
      boundaryExportObservations(project, srcRoot, graph, RULES),
      []
    );
  });
});

// ---------------------------------------------------------------------------
// Every export has a reason

test("export usage follows re-exports, namespaces, dynamic imports and text consumers", () => {
  const fixtureRoot = path.join(
    packageRoot,
    "test",
    "architecture-fixtures",
    "export-usage"
  );

  withArchitectureProject(packageRoot, (project) => {
    const usages = exportUsage(project, {
      roots: ["index.ts#default"],
      srcRoot: path.join(fixtureRoot, "src"),
      testRoots: [path.join(fixtureRoot, "test")],
      textConsumers: [
        {
          consumer: "tooling",
          file: path.join(fixtureRoot, "tooling.config.ts.txt"),
        },
      ],
    });

    assert.deepEqual(
      usages.map(
        ({ consumers, module, name }) =>
          `${module}#${name}: ${consumers.join(", ") || "nobody"}`
      ),
      [
        "copy.ts#copied: test",
        "copy.ts#uncopied: nobody",
        "index.ts#default: src",
        "index.ts#notARoot: nobody",
        "namespace.ts#accessed: test",
        "namespace.ts#untouched: nobody",
        "slice/inner.ts#chained: src",
        "slice/inner.ts#dropped: nobody",
        "slice/slice.ts#chained: src",
        "slice/slice.ts#dropped: nobody",
        "typed.ts#destructured: test",
        "typed.ts#reached: test",
        "typed.ts#unreached: nobody",
        "values.ts#testOnly: test",
        "values.ts#tooled: tooling",
        "values.ts#unused: nobody",
        "values.ts#used: src",
      ]
    );

    assert.deepEqual(unusedExports(usages), [
      "copy.ts#uncopied",
      "index.ts#notARoot",
      "namespace.ts#untouched",
      "slice/inner.ts#dropped",
      "slice/slice.ts#dropped",
      "typed.ts#unreached",
      "values.ts#unused",
    ]);

    assert.deepEqual(testOnlyExports(usages), [
      "copy.ts#copied",
      "namespace.ts#accessed",
      "typed.ts#destructured",
      "typed.ts#reached",
      "values.ts#testOnly",
    ]);
  });
});

/** The exports the host loads by name; nothing in the package imports them. */
const HOST_ROOTS = ["index.ts#default", "tui.ts#default", "gui.ts#default"];

let srcUsages: ExportUsage[] | undefined;

/** Who imports each src/ export, computed once for the checks below. */
const usagesOfSrc = () => {
  srcUsages ??= withArchitectureProject(packageRoot, (project) =>
    exportUsage(project, {
      roots: HOST_ROOTS,
      srcRoot,
      testRoots: [path.join(packageRoot, "test")],
      textConsumers: [
        {
          consumer: "tooling",
          file: path.join(packageRoot, "..", "..", "oxlint.config.ts"),
        },
        ...controlFixtures(
          path.join(packageRoot, "test", "controls", "fixtures")
        ).map((file) => ({ consumer: "test" as const, file })),
      ],
    })
  );

  return srcUsages;
};

test("every src/ export is imported outside its module", () => {
  const unused = unusedExports(usagesOfSrc());

  assert.deepEqual(
    unused,
    [],
    `exported but never imported:\n${unused.join("\n")}`
  );
});

/**
 * Exports only tests import, by why a test needs each one rather than the public route. A facade re-export only tests
 * use is not a seam: the test imports the declaring module instead.
 */
const TEST_SEAMS = {
  "deadline, limit or name a test asserts or plants exactly": [
    "platform/claims.ts#claimKey",
    "platform/owed-events.ts#OWED_FOR",
    "records/export-list.ts#PAGE_SIZE",
    "records/lease/file.ts#LEASE_FILE",
    "seal/page-budget.ts#OUTPUT_MAX_BYTES",
    "seal/page-budget.ts#OUTPUT_MAX_LINES",
  ],
  "failure or result a test asserts by its class": [
    "feature/agents/registration.ts#BundledFileInvalid",
    "platform/claims.ts#ClaimGranted",
    "seal/capture.ts#CaptureDrift",
    "seal/door.ts#Lockdown",
    "seal/door.ts#NotOwner",
    "seal/door.ts#SealReported",
    "workflow/review/binding/cancellation-latches.ts#StartCancelled",
    "workflow/ship/storage.ts#StorageUnanswered",
  ],
  "machine selector, input or event the routing and protocol tests drive": [
    "feature/dispatch/machine/selectors.ts#settlementRun",
    "feature/dispatch/settlement.ts#finished",
    "seal/door.ts#AdmissionDecisionSchema",
    "workflow/review/observer/definition.ts#RemoteInputSchema",
    "workflow/ship/handoff.ts#isUnproven",
    "workflow/ship/logic.ts#RenderReplySchema",
    "workflow/ship/machine/selectors.ts#acceptedRequest",
    "workflow/ship/machine/selectors.ts#handover",
    "workflow/ship/machine/selectors.ts#heldJobOf",
    "workflow/ship/machine/selectors.ts#isBusy",
    "workflow/ship/machine/selectors.ts#isSubmitting",
  ],
  "process slot the overlap test reads in both trees at one path": [
    "platform/mailroom.ts#inspection",
  ],
  "pure policy or rendering a unit test drives directly": [
    "feature/agents/agent.ts#agentOf",
    "feature/agents/registration.ts#parseMarkdown",
    "feature/dispatch/events.ts#isSessionEvent",
    "feature/dispatch/events.ts#sealsTouched",
    "feature/ledger/decide.ts#decide",
    "feature/ledger/decide.ts#verdictError",
    "feature/ledger/show.ts#entryRow",
    "feature/ledger/show.ts#sealHeader",
    "feature/report/gates.ts#Hold",
    "feature/report/gates.ts#coverageGate",
    "feature/report/gates.ts#dossierGate",
    "feature/report/gates.ts#driftGate",
    "feature/report/gates.ts#personnelGate",
    "feature/report/gates.ts#pushesBack",
    "feature/report/gates.ts#seatsGate",
    "feature/report/render.ts#renderReport",
    "records/archive.ts#zipRegularFileTree",
    "seal/diff.ts#hunkHeader",
    "seal/region-page.ts#pageRegions",
    "seal/resolved-ends.ts#endsPair",
    "workflow/ship/handoff.ts#sameShip",
  ],
  "schema the arbitraries, wire and contract tests generate from": [
    "feature/dispatch/seat.ts#PanelSeat",
    "feature/ledger/entry.ts#Carried",
    "feature/ledger/entry.ts#EntryIdSchema",
    "workflow/ship/state.ts#StepFromStored",
    "workflow/ship/storage.ts#AttachIntent",
    "workflow/ship/storage.ts#shipStorage",
  ],
  "service, layer or step a test composes a slice from": [
    "feature/dispatch/events.ts#subscribeSessionEvents",
    "feature/report/filing.ts#finalize",
    "gui.ts#configureInGui",
    "platform/mailroom.ts#MailroomTelemetry",
    "workflow/review/bureau.ts#reviewLayer",
  ],
};

test("only the reviewed test seams are exports that only tests import", () => {
  const testOnly = testOnlyExports(usagesOfSrc());
  const reviewed = Object.values(TEST_SEAMS).flat();

  assert.deepEqual(
    {
      stale: reviewed.filter((seam) => !testOnly.includes(seam)),
      unreviewed: testOnly.filter((seam) => !reviewed.includes(seam)),
    },
    { stale: [], unreviewed: [] }
  );
});

// ---------------------------------------------------------------------------
// The GUI bundle and the other package entries

/** What the desktop app supplies to the GUI bundle (ARCHITECTURE.md "Two forces"). */
const GUI_ALLOWED = ["@opencode/plugin/gui", "@opencode/plugin/rpc"];

/** The TUI part runs in the terminal host, which supplies its own plugin API besides the settings RPC client. */
const TUI_ALLOWED = ["@opencode/plugin/tui", "@opencode/plugin/rpc"];

/** The settings RPC definition alone. */
const RPC_ALLOWED = ["@opencode/plugin/rpc"];

const allowedBy = (extras: readonly string[]) => (specifier: string) =>
  specifier === "effect" ||
  specifier.startsWith("effect/") ||
  extras.some(
    (extra) => specifier === extra || specifier.startsWith(`${extra}/`)
  );

for (const [entry, extras] of [
  ["gui.ts", GUI_ALLOWED],
  ["tui.ts", TUI_ALLOWED],
  ["rpc.ts", RPC_ALLOWED],
] as const) {
  test(`${entry} reaches only effect and ${extras.join(", ")}`, () => {
    const closure = valueClosure(graph, entry);

    assert.deepEqual(
      closure.specifiers.filter((s) => !allowedBy(extras)(s)),
      [],
      `${entry} reaches packages its host does not supply, through ${closure.modules.join(", ")}`
    );
  });
}

test("the built GUI bundle requires only effect and @opencode/plugin/{gui,rpc}", (t) => {
  if (!existsSync(builtGui)) {
    t.skip(
      "dist/gui-experimental.cjs is missing: run `bun run build` (bun run check builds it first)"
    );

    return;
  }

  const required = [
    ...new Set(
      [
        ...readFileSync(builtGui, "utf-8").matchAll(
          /\brequire\(\s*["'](?<specifier>[^"']+)["']\s*\)/gu
        ),
      ].map(({ groups }) => groups?.specifier ?? "")
    ),
  ].toSorted();

  assert.deepEqual(
    required.filter((s) => !allowedBy(GUI_ALLOWED)(s)),
    [],
    `dist/gui-experimental.cjs requires: ${required.join(", ")}`
  );
});

// ---------------------------------------------------------------------------
// Every entry loads on its own

/** The directories directly under src/<parent>, as slice paths. */
const directoriesIn = (parent: string) =>
  existsSync(path.join(srcRoot, parent))
    ? readdirSync(path.join(srcRoot, parent), { withFileTypes: true }).flatMap(
        (entry) => (entry.isDirectory() ? [`${parent}/${entry.name}`] : [])
      )
    : [];

const sliceDirectories = () => [
  ...[...TOP_SLICES].filter((dir) => existsSync(path.join(srcRoot, dir))),
  ...directoriesIn("feature"),
  ...directoriesIn("workflow"),
];

const run = promisify(execFile);

/** Imports one module in a fresh Node process and reports any failure or output. */
const loadAlone = async (modulePath: string) => {
  const url = pathToFileURL(path.join(srcRoot, modulePath)).href;

  try {
    const { stderr, stdout } = await run(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `await import(${JSON.stringify(url)});`,
      ],
      { cwd: packageRoot, timeout: 60_000 }
    );

    return (
      [
        ["stdout", stdout],
        ["stderr", stderr],
      ] as const
    ).flatMap(([stream, output]) =>
      output === "" ? [] : [`${modulePath} wrote to ${stream}:\n${output}`]
    );
  } catch (error) {
    return [`${modulePath} failed to load on its own:\n${String(error)}`];
  }
};

test("the isolated import reports output from a successful child", async () => {
  const fixture = "../test/architecture-fixtures/noisy.mjs";

  const diagnostics = await loadAlone(fixture);

  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics[0], `${fixture} wrote to stdout:\nimport stdout\n`);
  assert.ok(diagnostics[1]?.startsWith(`${fixture} wrote to stderr:\n`));
  assert.match(diagnostics.join("\n"), /Warning: import warning/u);
});

test("the isolated import retains stderr when the child fails", async () => {
  const missing = "../test/architecture-fixtures/missing.mjs";

  const failures = await loadAlone(missing);

  assert.equal(failures.length, 1);
  assert.ok(failures[0]?.startsWith(`${missing} failed to load on its own:\n`));
  assert.match(failures.join("\n"), /Error \[ERR_MODULE_NOT_FOUND\]/u);
});

// What each published entry exports, types included. A change here is a change to the package's public surface:
// update this list and say so in the changeset.
const PackageExports = Schema.fromJsonString(
  Schema.Struct({ exports: Schema.Record(Schema.String, Schema.String) })
);

const PUBLISHED_ENTRIES = {
  ".": ["default"],
  "./rpc": ["DirectorateRpc"],
  "./tui": ["default"],
};

test("each published source entry exports exactly its recorded names", () => {
  const { exports } = Schema.decodeSync(PackageExports)(
    readFileSync(path.join(packageRoot, "package.json"), "utf-8")
  );

  const sourceEntries = Object.entries(exports).filter(([, file]) =>
    file.startsWith("./src/")
  );

  const actual = withArchitectureProject(packageRoot, ({ checker, program }) =>
    Object.fromEntries(
      sourceEntries.map(([entry, file]) => {
        const source = program.getSourceFile(path.join(packageRoot, file));
        const symbol = source && checker.getSymbolAtLocation(source);

        return [
          entry,
          (symbol ? checker.getExportsOfModule(symbol) : [])
            .map(({ name }) => name)
            .toSorted(),
        ];
      })
    )
  );

  assert.deepEqual(actual, PUBLISHED_ENTRIES);
});

test("every slice has its entry", () => {
  const missing = sliceDirectories()
    .map(entryOf)
    .filter((entry) => !existsSync(path.join(srcRoot, entry)));

  assert.deepEqual(missing, [], `missing slice entries: ${missing.join(", ")}`);
});

test("every slice entry and package entry loads in a fresh node process", async () => {
  const entries = [
    ...sliceDirectories()
      .map(entryOf)
      .filter((entry) => existsSync(path.join(srcRoot, entry))),
    "index.ts",
    "rpc.ts",
    "tui.ts",
    "gui.ts",
  ];

  const results = await Promise.all(entries.map(loadAlone));
  const failures = results.flat();

  assert.deepEqual(failures, [], failures.join("\n\n"));
});
