import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import type { Project } from "typescript/unstable/sync";

import { scanTree, withArchitectureProject } from "./architecture-graph.ts";
import {
  askDag,
  capabilityAnchors,
} from "./architecture-semantic-capabilities.ts";
import type { Family } from "./architecture-semantic-capabilities.ts";
import {
  importedFrom,
  packageRoot,
  sealFixtures,
  snapshotFixtures,
  source,
  sourceRoot,
  substitute,
  withFixtures,
} from "./architecture-semantic-fixtures.ts";
import { semanticFiles } from "./architecture-semantic-project.ts";
import { sealWrites } from "./architecture-semantic-seal.ts";
import { snapshotReads } from "./architecture-semantic-snapshots.ts";
import { actorWaits, askCycles } from "./architecture-semantic-waits.ts";

const binding = "workflow/review/binding.ts";
const bindingEffect = "workflow/review/binding/effect";
const mark = `${bindingEffect}/mark.ts`;
const link = `${bindingEffect}/link.ts`;
const retire = `${bindingEffect}/retire.ts`;

const packageSnapshotReads = (project: Project) =>
  snapshotReads(project, sourceRoot, semanticFiles(project, sourceRoot));

test("G3 keeps the hinted committed read in the Review selector", () => {
  const bureau = "workflow/review/bureau.ts";
  const owner = "workflow/review/machine/";
  const selectors = `${owner}selectors.ts`;
  const read = "snapshot.context.holding.seal";

  const selectorLine =
    source(selectors)
      .split("\n")
      .findIndex((line) => line.includes(read)) + 1;

  assert.ok(selectorLine > 0);
  assert.ok(
    withArchitectureProject(packageRoot, packageSnapshotReads).some(
      ({ file, line, allowed, snapshotOwners }) =>
        file === selectors &&
        line === selectorLine &&
        allowed &&
        snapshotOwners.includes(owner)
    )
  );

  const withoutSelector = substitute(
    source(bureau),
    "  committedSeal as selectCommittedSeal,\n",
    ""
  );

  const mutant = substitute(
    `import { holds } from "./machine/context.ts";\n${withoutSelector}`,
    "office.peekWith(id, selectCommittedSeal)",
    `office.peekWith(id, (snapshot) =>
      holds(snapshot.context)
        ? ${read}
        : undefined
    )`
  );

  const leakedLine =
    mutant.split("\n").findIndex((line) => line.includes(read)) + 1;

  assert.ok(leakedLine > 0);
  assert.ok(
    withFixtures({ [bureau]: mutant }, packageSnapshotReads).some(
      ({ file, line, allowed, snapshotOwners }) =>
        file === bureau &&
        line === leakedLine &&
        !allowed &&
        snapshotOwners.includes(owner)
    )
  );
});

const markerSeed = () =>
  `import { Fiber } from "effect";\n${source(binding)}\nexport const markerJoinProof = Fiber.join;\n`;

const proofWaits = (project: Project, ...paths: string[]) =>
  actorWaits(
    project,
    sourceRoot,
    semanticFiles(project, sourceRoot),
    new Set(paths)
  );

const assertVariantCoverage = (project: Project) => {
  const fixtureRoot = path.join(
    packageRoot,
    "test/architecture-fixtures/semantic"
  );

  const file = "outside-machine.mts";

  assert.ok(scanTree(fixtureRoot).some((module) => module.path === file));

  const files = semanticFiles(project, fixtureRoot);

  assert.deepEqual(
    project.program.getSemanticDiagnostics(path.join(fixtureRoot, file)),
    []
  );
  assert.deepEqual(
    snapshotReads(project, fixtureRoot, files).map((row) => [
      row.file,
      row.allowed,
      row.line,
    ]),
    [
      [file, false, 7],
      [file, false, 12],
    ]
  );
};

test("G3 and G4 decide by resolved snapshot and Seal identities", () => {
  const snapshotProbes = snapshotFixtures();

  const result = withFixtures(
    { ...sealFixtures(), ...snapshotProbes, [binding]: markerSeed() },
    (project) => {
      const files = semanticFiles(project, sourceRoot);

      return {
        asks: actorWaits(project, sourceRoot, files, new Set()),
        sealWrites: sealWrites(project, sourceRoot, files),
        snapshots: snapshotReads(project, sourceRoot, files),
      };
    }
  );

  const fixtureReads = result.snapshots.filter(
    ({ file, line }) =>
      Object.hasOwn(snapshotProbes, file) &&
      (file !== "workflow/review/machine/selectors.ts" || line <= 3)
  );

  assert.ok(
    result.snapshots
      .filter(({ file }) => file === "workflow/review/machine/selectors.ts")
      .every(({ allowed }) => allowed),
    "the fixture preserves the owning selector module"
  );

  assert.deepEqual(
    fixtureReads
      .map(({ file, line, allowed }) => [file, line, allowed])
      .toSorted(),
    [
      ["platform/snapshot-probe.ts", 2, false],
      ["platform/snapshot-probe.ts", 3, false],
      ["platform/station/route-snapshot-probe.ts", 2, false],
      ["workflow/review/machine/selectors.ts", 3, true],
      ["workflow/review/observer/machine/snapshot-probe.ts", 4, false],
      ["workflow/ship/snapshot-probe.ts", 11, false],
      ["workflow/ship/snapshot-probe.ts", 6, false],
      ["workflow/ship/snapshot-probe.ts", 7, false],
      ["workflow/ship/snapshot-probe.ts", 8, false],
    ]
  );
  assert.deepEqual(
    fixtureReads.find(({ file }) => file.includes("/observer/"))
      ?.snapshotOwners,
    ["workflow/review/machine/"]
  );
  assert.deepEqual(
    fixtureReads.find(
      ({ file }) => file === "platform/station/route-snapshot-probe.ts"
    )?.snapshotOwners,
    ["platform/station/machine/"]
  );
  assert.ok(
    result.snapshots.some(
      ({ file, allowed }) =>
        file === "platform/station/machine/selectors.ts" && allowed
    ),
    "the real Station selectors read the relocated machine"
  );
  assert.deepEqual(
    fixtureReads.find(
      ({ file, line }) =>
        file === "workflow/ship/snapshot-probe.ts" && line === 8
    )?.snapshotOwners,
    ["workflow/ship/machine/"]
  );

  const foreign = result.sealWrites.filter(
    ({ file }) => file === "workflow/review/ownership-probe.ts"
  );

  assert.deepEqual(foreign.map(({ operation }) => operation).toSorted(), [
    "withContainment",
    "withCustody",
    "withDispatches",
    "withProtocol",
    "withShip",
    "withWindow",
  ]);
  assert.ok(foreign.every(({ allowed }) => !allowed));

  for (const { operation } of foreign) {
    assert.ok(
      result.sealWrites.some(
        (write) => write.operation === operation && write.allowed
      ),
      operation
    );
  }

  assert.ok(
    !result.sealWrites.some(
      ({ file }) =>
        file === binding || file.startsWith("workflow/review/binding/")
    ),
    "Binding composes the owner's transitions"
  );

  const versionPatch = "seal/version-patch.ts";

  const versionLine =
    source(versionPatch)
      .split("\n")
      .findIndex((line) => line.includes("old.matches(now)")) + 1;

  assert.ok(versionLine > 0);
  assert.ok(
    !result.snapshots.some(
      ({ file, line }) => file === versionPatch && line === versionLine
    )
  );

  assert.ok(
    result.asks.some(
      (row) =>
        row.wire === "review.clearMarker" &&
        row.mode === "notify" &&
        row.allowed
    )
  );
});

test("the package project includes the .mts reader and G5 observes the real wired callers and holder", () => {
  const rows = withArchitectureProject(packageRoot, (project) => {
    assertVariantCoverage(project);

    return actorWaits(project, sourceRoot, semanticFiles(project, sourceRoot));
  });

  const match = (
    file: string,
    caller: Family,
    destination: Family,
    mode: string,
    operation: string
  ) =>
    rows.some(
      (row) =>
        row.file === file &&
        row.caller === caller &&
        row.destination === destination &&
        row.mode === mode &&
        row.operation === operation &&
        row.allowed
    );

  assert.ok(match(binding, "review", "binding", "notify", "tell"));
  assert.ok(match("index.ts", "binding", "review", "wait", "autoReport"));
  assert.ok(match("index.ts", "binding", "ship", "wait", "ask"));
  assert.equal(rows.filter(({ wire }) => wire !== undefined).length, 16);
  assert.deepEqual(
    rows
      .filter(
        ({ wire }) =>
          wire?.startsWith("binding.") || wire === "review.clearMarker"
      )
      .map(({ wire, mode, destination }) => [wire, mode, destination])
      .toSorted(),
    [
      ["binding.autoReport", "wait", "review"],
      ["binding.clearMarker", "notify", "binding"],
      ["binding.sealed", "wait", "ship"],
      ["review.clearMarker", "notify", "binding"],
    ]
  );
  assert.deepEqual(
    rows
      .filter(
        ({ file, insideActor }) =>
          file.startsWith(`${bindingEffect}/`) && insideActor
      )
      .map(({ file, destination, mode, operation, allowed }) => [
        path.basename(file),
        destination,
        mode,
        operation,
        allowed,
      ])
      .toSorted(),
    [
      ["link.ts", "ship", "wait", "ask", true],
      ["mark.ts", "binding", "notify", "tell", true],
      ["open.ts", "review", "wait", "capture", true],
      ["open.ts", "review", "wait", "mutate", true],
      ["retire.ts", "review", "wait", "autoReport", true],
    ]
  );

  for (const [file, call, operation, mode] of [
    [link, "yield* CommittedBindingSchema.match(", "ask", "wait"],
    [link, "yield* notifyShip(", "ask", "wait"],
    [retire, "yield* autoReport(", "autoReport", "wait"],
    [mark, "yield* clearMarker(", "tell", "notify"],
  ] as const) {
    const line =
      source(file)
        .split("\n")
        .findIndex((text) => text.includes(call)) + 1;

    assert.ok(
      rows.some(
        (row) =>
          row.file === file &&
          row.line === line &&
          !row.insideActor &&
          row.operation === operation &&
          row.mode === mode
      ),
      `Missing non-actor observation at ${file}:${line}: ${operation}`
    );
  }

  assert.ok(match("index.ts", "station", "ship", "wait", "sessionEvent"));
  assert.ok(match("index.ts", "station", "review", "wait", "post"));
  assert.ok(match("index.ts", "station", "ship", "notify", "tell"));
  assert.ok(match("index.ts", "station", "review", "notify", "reconcile"));
  assert.ok(
    match("workflow/ship/office.ts", "external", "ship", "wait", "observe")
  );
  assert.ok(
    match(
      "feature/dispatch/launch.ts",
      "dispatch",
      "review",
      "wait",
      "takeOrigin"
    )
  );
  assert.deepEqual(
    rows
      .filter(({ wire }) => wire === "station.missed")
      .map(({ caller, destination, mode }) => [caller, destination, mode])
      .toSorted(),
    [
      ["station", "review", "notify"],
      ["station", "ship", "notify"],
    ]
  );
  assert.ok(
    match("feature/dispatch/post.ts", "dispatch", "review", "wait", "post")
  );
  assert.ok(
    match("feature/dispatch/launch.ts", "dispatch", "review", "wait", "post")
  );
  assert.deepEqual(
    rows
      .filter(({ caller, insideActor }) => caller === "ship" && insideActor)
      .map(({ file, destination, mode, operation, allowed }) => [
        file,
        destination,
        mode,
        operation,
        allowed,
      ])
      .toSorted(),
    [
      ["workflow/ship/effect/attached.ts", "review", "wait", "mutate", true],
      ["workflow/ship/effect/repaired.ts", "review", "wait", "mutate", true],
    ]
  );

  for (const file of [
    "workflow/ship/effect/attached.ts",
    "workflow/ship/effect/repaired.ts",
  ]) {
    assert.ok(
      rows.some(
        (row) =>
          row.file === file &&
          row.caller === "ship" &&
          row.destination === "review" &&
          row.operation === "mutate" &&
          row.mode === "wait" &&
          !row.insideActor &&
          row.allowed
      ),
      `Missing non-actor Ship stamp at ${file}`
    );
  }

  assert.ok(
    match("workflow/review/logic.ts", "review", "review", "inline", "mutate")
  );

  const logic = "workflow/review/logic.ts";
  const producer = "workflow/review/foreign-recovery.ts";

  const effectLine =
    source(logic)
      .split("\n")
      .findIndex((line) => line.startsWith("export const reconcileLogic =")) +
    2;

  assert.ok(effectLine > 1);
  assert.ok(
    rows.some(
      (row) =>
        row.file === logic &&
        row.line === effectLine &&
        row.caller === "review" &&
        row.destination === "review" &&
        row.insideActor &&
        row.operation === "mutate" &&
        row.mode === "inline" &&
        row.allowed
    ),
    "the reconciliation invoke commits inline under the key it holds"
  );
  assert.ok(
    rows.some(
      (row) =>
        row.file === producer &&
        row.caller === "review" &&
        row.destination === "review" &&
        row.operation === "mutate" &&
        row.mode === "wait" &&
        !row.insideActor &&
        row.allowed
    ),
    "the external recovery producer waits for the foreign writer"
  );
  assert.deepEqual(
    rows.filter(({ allowed }) => !allowed),
    []
  );

  assert.deepEqual(askCycles(), []);
  const cyclic = new Map([...askDag, ["review", ["binding"]]] as const);
  assert.equal(askCycles(cyclic).length, 1);
});

test("G5 rejects using the embedded seal key inside the real Review reconciliation invoke", () => {
  const logic = "workflow/review/logic.ts";

  const mutant = substitute(
    source(logic),
    "settleChildren(seal, input.id)",
    "settleChildren(seal)"
  );

  withFixtures({ [logic]: mutant }, (project) => {
    const denied = proofWaits(project, logic).filter(({ allowed }) => !allowed);

    assert.equal(denied.length, 1);
    const [row] = denied;
    assert.ok(row);
    assert.deepEqual(
      [
        row.file,
        row.caller,
        row.destination,
        row.insideActor,
        row.mode,
        row.operation,
      ],
      [logic, "review", "review", true, "wait", "mutate"]
    );
    assert.match(
      mutant.split("\n")[row.line - 2] ?? "",
      /export const reconcileLogic =/u
    );
  });
});

test("G5 requires a registry update after relocation and only exempts proven inline holder commits", () => {
  const sessions = "seal/sessions.ts";
  const relocated = "seal/reconcile-port.mts";
  const logic = "workflow/review/logic.ts";

  const member =
    "  readonly reconcile: (sealId: SealId) => Effect.Effect<void>;";

  const origin =
    "  readonly takeOrigin: (call: CallId) => Effect.Effect<SealId | undefined>;";

  const body = substitute(
    substitute(
      substitute(substitute(source(sessions), member, ""), origin, ""),
      "interface LaunchOriginsService {",
      'interface LaunchOriginsService extends Pick<ReconcilePort, "takeOrigin"> {'
    ),
    "interface ReviewReconciliationService extends Readonly<",
    'interface ReviewReconciliationService extends Pick<ReconcilePort, "reconcile">, Readonly<'
  );

  const overrides = {
    [sessions]: `import type { ReconcilePort } from "./reconcile-port.mts";\n${body}`,
    [relocated]: `import type { Effect } from "effect";
import type { CallId } from "../platform/host-id.ts";
import type { SealId } from "./seal-id.ts";
export interface ReconcilePort {
${member}
${origin}
}`,
    [logic]: `${source(logic)}
import { Schema as ProbeSchema } from "effect";
import { SealIdSchema as ProbeSealId } from "../../seal/seal-id.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { RecoveryWake, ReviewDoor } from "../../seal/seal.ts";
const probeMutate = (id: SealId) => ReviewDoor.use((door) =>
  door.mutate(id, RecoveryWake.make({}), () => Effect.succeed({ out: undefined }))
).pipe(Effect.asVoid);
const ProbeInput = ProbeSchema.Struct({ id: ProbeSealId, other: ProbeSealId });
export const probeOfficeOnly = (id: SealId) => probeMutate(id);
export const probeNoHolder = createEffectLogic({
  effect: ({ input }) => probeMutate(input.id),
  schemas: { input: ProbeInput },
});
export const probeForeignHolder = createEffectLogic({
  effect: ({ input }) => behindInnerDoor(input.id, probeMutate(input.other)),
  schemas: { input: ProbeInput },
});
export const probeSameHolder = createEffectLogic({
  effect: ({ input }) => behindInnerDoor(input.id, probeMutate(input.id)),
  schemas: { input: ProbeInput },
});
`,
  };

  withFixtures(overrides, (project) => {
    const files = semanticFiles(project, sourceRoot);

    const observed = new Set([
      "feature/dispatch/events.ts",
      "feature/dispatch/launch.ts",
      "feature/dispatch/post.ts",
      logic,
    ]);

    assert.throws(
      () => actorWaits(project, sourceRoot, files, observed),
      /Missing capability declaration seal\/sessions\.ts#takeOrigin/u
    );

    const relocatedOrigin = capabilityAnchors.map((anchor) =>
      anchor.names.includes("takeOrigin")
        ? { ...anchor, paths: [relocated] }
        : anchor
    );

    assert.throws(
      () => actorWaits(project, sourceRoot, files, observed, relocatedOrigin),
      /Missing capability declaration seal\/sessions\.ts#reconcile/u
    );

    const updated = relocatedOrigin.map((anchor) =>
      anchor.names.includes("reconcile")
        ? { ...anchor, paths: [relocated] }
        : anchor
    );

    const rows = actorWaits(project, sourceRoot, files, observed, updated);

    assert.ok(
      rows.some(
        (row) =>
          row.file === "feature/dispatch/post.ts" &&
          row.operation === "reconcile" &&
          row.destination === "review" &&
          row.mode === "notify"
      )
    );
    assert.ok(
      rows.some(
        (row) =>
          row.file === "feature/dispatch/launch.ts" &&
          row.operation === "takeOrigin" &&
          row.destination === "review" &&
          row.mode === "wait" &&
          row.allowed
      )
    );
    const probes = overrides[logic].split("\n");

    for (const [name, mode, allowed, insideActor] of [
      ["probeOfficeOnly", "wait", true, false],
      ["probeNoHolder", "wait", false, true],
      ["probeForeignHolder", "wait", false, true],
      ["probeSameHolder", "inline", true, true],
    ] as const) {
      const start = probes.findIndex((line) =>
        line.includes(`export const ${name} `)
      );

      const line = start + (insideActor ? 2 : 1);
      assert.ok(start > 0);
      assert.ok(
        rows.some(
          (row) =>
            row.file === logic &&
            row.line === line &&
            row.operation === "mutate" &&
            row.caller === "review" &&
            row.destination === "review" &&
            row.mode === mode &&
            row.allowed === allowed &&
            row.insideActor === insideActor
        ),
        name
      );
    }
  });
});

const postedMarker = `mailroom
      .detach(
        Effect.flatMap(Deferred.await(teller), (tell) => tell(session, seal))
      )
      .pipe(Effect.asVoid)`;

const assertMarkerWait = (rows: ReturnType<typeof actorWaits>) => {
  const denied = rows.filter(
    ({ allowed, destination, insideActor, operation, mode }) =>
      !allowed &&
      insideActor &&
      destination === "binding" &&
      operation === "tell" &&
      mode === "wait"
  );

  assert.ok(denied.some(({ wire }) => wire === "review.clearMarker"));
  assert.ok(
    denied.some(({ file, wire }) => file === mark && wire === undefined)
  );
};

test("G5 rejects awaiting the same marker tell without changing imports", () => {
  const mutant = substitute(
    source(binding),
    postedMarker,
    "Effect.flatMap(Deferred.await(teller), (tell) => tell(session, seal))"
  );

  const result = withFixtures({ [binding]: mutant }, (project) =>
    proofWaits(project, mark)
  );

  assertMarkerWait(result);
});

test("G5 rejects joining a detached marker fiber under a deadline", () => {
  const mutant = substitute(
    markerSeed(),
    postedMarker,
    postedMarker.replace(
      ".pipe(Effect.asVoid)",
      ".pipe(Effect.flatMap(Fiber.join), Effect.timeoutOption('1 second'), Effect.asVoid)"
    )
  );

  const result = withFixtures({ [binding]: mutant }, (project) =>
    proofWaits(project, mark)
  );

  assertMarkerWait(result);
});

test("G5 follows the actual Binding provider arguments, including a no-op", () => {
  const unretired = substitute(
    source(binding),
    "Effect.provideService(RetireReplacedReview, autoReport)",
    "Effect.provideService(RetireReplacedReview, () => Effect.void)"
  );

  const wrapped = substitute(
    unretired,
    "const office = yield* (yield* KeyedActorFamily)",
    "const office = yield* Effect.provideService((yield* KeyedActorFamily)"
  );

  const mutant = substitute(
    wrapped,
    `      Effect.provideService(NotifySealedShip, sealed),
      Effect.provideService(DetachedBindingMarker, { clearMarker })
    );`,
    `      Effect.provideService(DetachedBindingMarker, { clearMarker })
    ), NotifySealedShip, NotifySealedShip.of((seal) => {
      void sealed;
      return autoReport(seal.id, "swap").pipe(Effect.ignore);
    }));`
  );

  const rows = withFixtures({ [binding]: mutant }, (project) =>
    proofWaits(project, link, retire)
  );

  assert.ok(rows.some(({ wire }) => wire === "binding.sealed"));
  assert.deepEqual(
    rows
      .filter(
        ({ file, insideActor }) =>
          insideActor && (file === link || file === retire)
      )
      .map(({ file, destination, operation, mode }) => [
        file,
        destination,
        operation,
        mode,
      ]),
    [[link, "review", "autoReport", "wait"]]
  );
});

test("G5 rejects a conflicting Binding provider imported under another name", () => {
  const file = "workflow/review/conflicting-provider-probe.ts";

  const probe = `import { Effect } from "effect";
import { NotifySealedShip as Notify } from "./binding/ports.ts";
export const override = Effect.provideService(Effect.void, Notify, () => Effect.void);
`;

  assert.throws(
    () =>
      withFixtures({ [file]: probe }, (project) => proofWaits(project, file)),
    /Conflicting G5 Binding service installation/u
  );
});

test("G5 follows the resolved Binding tag from a Review actor and only runs real match branches", () => {
  const file = "workflow/review/provided-ship-probe.ts";

  const probe = `import { createEffectLogic } from "@xstate/effect";
import { Effect, pipe, Schema } from "effect";
import { NotifySealedShip as Notify } from "./binding/ports.ts";
import { ShipNoticeSchema } from "./binding/intent.ts";
import { BackgroundWrite } from "../../seal/door.ts";
import { Seal } from "../../seal/record.ts";
import { ReviewDoor } from "../../seal/sessions.ts";
const Input = Schema.Struct({ notice: ShipNoticeSchema, seal: Seal });
export const awaited = createEffectLogic({
  effect: ({ input }) => Notify.use((send) => pipe(input.notice, ShipNoticeSchema.match({
    KickoffNotice: () => send(input.seal),
    NoShipNotice: () => Effect.void,
    RecheckNotice: () => Effect.void,
  }))), // wait
  schemas: { input: Input },
});
export const noCall = createEffectLogic({
  effect: ({ input }) => Effect.gen(function* () {
    const send = yield* Notify;
    yield* ShipNoticeSchema.match(input.notice, {
      KickoffNotice: () => Effect.void,
      NoShipNotice: () => Effect.void,
      RecheckNotice: () => Effect.void,
      WrongKey: () => send(input.seal),
    });
  }),
  schemas: { input: Input },
});
const pending = (input: typeof Input.Type, door: ReviewDoor["Service"]) =>
  ShipNoticeSchema.match(input.notice, {
    KickoffNotice: () => ({ handle: Effect.succeed({ afterHandled: Effect.void }) }),
    NoShipNotice: () => ({ handle: Effect.succeed({ afterHandled: Effect.void }) }),
    RecheckNotice: () => ({ handle: door.post(input.seal.id, BackgroundWrite.make({}), () => Effect.succeed({ out: undefined }), () => Effect.void) }),
  });
export const retained = createEffectLogic({
  effect: ({ input }) => Effect.gen(function* () { // notify only
    const door = yield* ReviewDoor;
    const { handle } = pending(input, door);
    yield* handle;
  }),
  schemas: { input: Input },
});
export const completed = createEffectLogic({
  effect: ({ input }) => Effect.gen(function* () { // notify and wait
    const door = yield* ReviewDoor;
    const { handle } = pending(input, door);
    const { afterHandled } = yield* handle;
    yield* afterHandled;
  }),
  schemas: { input: Input },
});
`;

  const rows = withFixtures({ [file]: probe }, (project) =>
    proofWaits(project, file)
  );

  const at = (marker: string) =>
    probe.split("\n").findIndex((text) => text.endsWith(marker)) + 1;

  assert.deepEqual(
    rows
      .filter(
        (row) =>
          row.file === file && row.destination === "ship" && row.insideActor
      )
      .map(({ caller, mode, operation, allowed }) => [
        caller,
        mode,
        operation,
        allowed,
      ]),
    [["review", "wait", "ask", false]]
  );
  assert.ok(
    rows
      .filter((row) => row.file === file && row.destination === "ship")
      .every(({ line }) => line <= at("// wait"))
  );
  assert.deepEqual(
    rows
      .filter(
        ({ file: site, operation, insideActor }) =>
          site === file && operation === "post" && insideActor
      )
      .map(({ line, mode, allowed }) => [line, mode, allowed]),
    [
      [at("// notify only"), "notify", true],
      [at("// notify and wait"), "notify", true],
      [at("// notify and wait"), "wait", false],
    ]
  );
});

test("G5 recognizes waits and notifications through the existing post and Ship wrappers", () => {
  const post = "workflow/review/observer/post-probe.ts";
  const ship = "workflow/review/ask-probe.ts";
  const office = "workflow/ship/office.ts";

  const posted = `import { Effect } from "effect";
import { awaitPostedWrite, hookWrite } from "${importedFrom(post, "feature/dispatch/post.ts")}";
import type { SealId } from "${importedFrom(post, "seal/seal-id.ts")}";
import { ReviewDoor, ReviewReconciliation } from "${importedFrom(post, "seal/sessions.ts")}";
export const discarded = (id: SealId) => Effect.gen(function* () {
  const door = yield* ReviewDoor;
  const recovery = yield* ReviewReconciliation;
  yield* hookWrite({ post: door.post, reconcile: recovery.reconcile }, id, "proof", () => Effect.succeed({ out: undefined }));
});
export const waiting = (id: SealId) => Effect.gen(function* () {
  const door = yield* ReviewDoor;
  const recovery = yield* ReviewReconciliation;
  const { afterHandled: write } = yield* hookWrite({ post: door.post, reconcile: recovery.reconcile }, id, "proof", () => Effect.succeed({ out: undefined }));
  const completion = write;
  yield* awaitPostedWrite(completion).pipe(Effect.timeoutOption("1 second"));
});`;

  const sealed = `import { Effect } from "effect";
import { Mailroom } from "${importedFrom(ship, "platform/mailroom.ts")}";
import type { Seal } from "${importedFrom(ship, "seal/record.ts")}";
import type { registerShip } from "${importedFrom(ship, "workflow/ship/office.ts")}";
type Ship = Effect.Success<ReturnType<typeof registerShip>>;
export const notify = (ship: Ship, seal: Seal) => Effect.gen(function* () {
  const room = yield* Mailroom;
  yield* room.detach(ship.sealed(seal));
});
export const wait = (ship: Ship, seal: Seal) => Effect.gen(function* () {
  const room = yield* Mailroom;
  yield* room.detach(Effect.void);
  yield* ship.sealed(seal);
  yield* Effect.flatMap(Effect.succeed(seal), ship.sealed); // callback
});`;

  const rows = withFixtures(
    {
      [post]: posted,
      [ship]: sealed,
      [office]: substitute(
        source(office),
        "yield* actors.ask(events, parentID, (requestId) => ({",
        "const ask = actors.ask;\n    yield* ask(events, parentID, (requestId) => ({"
      ),
    },
    (project) => proofWaits(project, post, ship)
  );

  const callback =
    sealed.split("\n").findIndex((line) => line.endsWith("// callback")) + 1;

  assert.deepEqual(
    rows
      .filter((row) => row.file === ship && row.line === callback)
      .map(({ allowed, caller, destination, mode, operation }) => [
        allowed,
        caller,
        destination,
        mode,
        operation,
      ]),
    [[false, "review", "ship", "wait", "ask"]]
  );

  for (const [file, destination] of [
    [post, "review"],
    [ship, "ship"],
  ]) {
    const found = rows.filter((row) => row.file === file);

    assert.deepEqual(
      new Set(
        found.map((row) => `${row.allowed}:${row.mode}:${row.destination}`)
      ),
      new Set([`true:notify:${destination}`, `false:wait:${destination}`]),
      file
    );
  }
});
