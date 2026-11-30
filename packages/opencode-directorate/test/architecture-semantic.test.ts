import assert from "node:assert/strict";
import { test } from "node:test";

import type { Project } from "typescript/unstable/sync";

import { askDag } from "./architecture-semantic-capabilities.ts";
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
import {
  semanticFiles,
  withSemanticProject,
} from "./architecture-semantic-project.ts";
import { sealWrites } from "./architecture-semantic-seal.ts";
import { snapshotReads } from "./architecture-semantic-snapshots.ts";
import { actorWaits, askCycles } from "./architecture-semantic-waits.ts";

const binding = "workflow/review/binding.ts";

const markerSeed = () =>
  `${substitute(source(binding), "  FileSystem,", "  Fiber,\n  FileSystem,")}\nexport const markerJoinProof = Fiber.join;\n`;

const proofWaits = (project: Project, ...paths: string[]) =>
  actorWaits(
    project,
    sourceRoot,
    semanticFiles(project, sourceRoot),
    new Set(paths)
  );

test("G3 and G4 decide by resolved snapshot and Seal identities", () => {
  const result = withFixtures(
    { ...sealFixtures(), ...snapshotFixtures(), [binding]: markerSeed() },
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
    ({ file }) =>
      file.endsWith("/snapshot-probe.ts") ||
      file.endsWith("/machine/selectors.ts")
  );

  assert.deepEqual(
    fixtureReads
      .map(({ file, line, allowed }) => [file, line, allowed])
      .toSorted(),
    [
      ["platform/snapshot-probe.ts", 2, false],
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
    !result.sealWrites.some(({ file }) => file === binding),
    "Binding composes the owner's transitions"
  );

  const versionLine =
    source("seal/capture.ts")
      .split("\n")
      .findIndex((line) => line.includes("old.matches(now)")) + 1;

  assert.ok(versionLine > 0);
  assert.ok(
    !result.snapshots.some(
      ({ file, line }) => file === "seal/capture.ts" && line === versionLine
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

test("G5 observes actual wired callers, completion waits and an inline holder", () => {
  const rows = withSemanticProject(packageRoot, (project) =>
    actorWaits(project, sourceRoot, semanticFiles(project, sourceRoot))
  );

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
  assert.ok(match("index.ts", "station", "ship", "wait", "sessionEvent"));
  assert.ok(match("index.ts", "station", "review", "wait", "post"));
  assert.ok(
    match("feature/dispatch/events.ts", "dispatch", "review", "wait", "post")
  );
  assert.ok(
    match("feature/dispatch/launch.ts", "dispatch", "review", "wait", "post")
  );
  assert.ok(
    match("workflow/ship/logic.ts", "ship", "review", "wait", "mutate")
  );
  assert.ok(
    match("workflow/review/logic.ts", "review", "review", "inline", "mutate")
  );
  assert.deepEqual(askCycles(), []);
  const cyclic = new Map([...askDag, ["review", ["binding"]]] as const);
  assert.equal(askCycles(cyclic).length, 1);
});

const postedMarker = `mailroom
      .detach(
        Deferred.await(teller).pipe(
          Effect.flatMap((tell) => tell(session, seal))
        )
      )
      .pipe(Effect.asVoid)`;

test("G5 rejects awaiting the same marker tell without changing imports", () => {
  const mutant = substitute(
    source(binding),
    postedMarker,
    `Deferred.await(teller).pipe(Effect.flatMap((tell) => tell(session, seal)))`
  );

  const result = withFixtures({ [binding]: mutant }, (project) =>
    proofWaits(project)
  );

  assert.ok(
    result.some(
      (row) =>
        row.wire === "review.clearMarker" && row.mode === "wait" && !row.allowed
    )
  );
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
    proofWaits(project)
  );

  assert.ok(
    result.some(
      (row) =>
        row.wire === "review.clearMarker" && row.mode === "wait" && !row.allowed
    )
  );
});

test("G5 distinguishes posting from awaiting a recovered, renamed completion", () => {
  const file = "workflow/review/observer/post-probe.ts";

  const probe = `import { Effect } from "effect";
import { answered, hookWrite } from "${importedFrom(file, "feature/dispatch/events.ts")}";
import type { SealId } from "${importedFrom(file, "seal/seal-id.ts")}";
import { Sessions } from "${importedFrom(file, "seal/sessions.ts")}";
export const discarded = (id: SealId) => Effect.gen(function* () {
  const sessions = yield* Sessions;
  yield* hookWrite(sessions, id, "proof", () => Effect.succeed({ out: undefined }));
});
export const waiting = (id: SealId) => Effect.gen(function* () {
  const sessions = yield* Sessions;
  const { settled: write } = yield* hookWrite(sessions, id, "proof", () => Effect.succeed({ out: undefined }));
  const completion = write;
  yield* answered(completion).pipe(Effect.timeoutOption("1 second"));
});`;

  const rows = withFixtures({ [file]: probe }, (project) =>
    proofWaits(project, file).filter((row) => row.file === file)
  );

  assert.deepEqual(
    new Set(
      rows.map(
        ({ allowed, mode, destination }) => `${allowed}:${mode}:${destination}`
      )
    ),
    new Set(["true:notify:review", "false:wait:review"])
  );
});

test("G5 rejects a Review wait through the existing Ship service wrapper, not a discarded notification", () => {
  const file = "workflow/review/ask-probe.ts";

  const probe = `import { Effect } from "effect";
import { Mailroom } from "${importedFrom(file, "platform/mailroom.ts")}";
import type { Seal } from "${importedFrom(file, "seal/record.ts")}";
import type { registerShip } from "${importedFrom(file, "workflow/ship/office.ts")}";
type Ship = Effect.Success<ReturnType<typeof registerShip>>;
export const notify = (ship: Ship, seal: Seal) => Effect.gen(function* () {
  const room = yield* Mailroom;
  yield* room.detach(ship.sealed(seal));
});
export const wait = (ship: Ship, seal: Seal) => Effect.gen(function* () {
  const room = yield* Mailroom;
  yield* room.detach(Effect.void);
  yield* ship.sealed(seal);
});`;

  const rows = withFixtures({ [file]: probe }, (project) =>
    proofWaits(project, file).filter((row) => row.file === file)
  );

  assert.deepEqual(
    new Set(
      rows.map(
        ({ allowed, mode, destination }) => `${allowed}:${mode}:${destination}`
      )
    ),
    new Set(["true:notify:ship", "false:wait:ship"])
  );
});
