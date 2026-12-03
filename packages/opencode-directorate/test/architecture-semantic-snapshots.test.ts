import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { withArchitectureProject } from "./architecture-graph.ts";
import {
  importedFrom,
  packageRoot,
  source,
  sourceRoot,
  withFixtures,
} from "./architecture-semantic-fixtures.ts";
import { semanticFiles } from "./architecture-semantic-project.ts";
import { snapshotReads } from "./architecture-semantic-snapshots.ts";

const review = "workflow/review/machine/pilot.ts";
const selectors = "workflow/review/machine/selectors.ts";
const observer = "workflow/review/observer/machine/regions/pilot.ts";
const outside = "workflow/review/snapshot-surface.ts";
const office = "platform/snapshot-office.ts";
const leaseSelectors = "records/lease/machine/selectors.ts";
const holding = "records/lease/machine/machine.ts";
const foreign = "workflow/review/snapshot-predicate.ts";

test("G3 rejects snapshot inspection outside the machine that owns it", () => {
  const rows = withArchitectureProject(packageRoot, (project) =>
    snapshotReads(project, sourceRoot, semanticFiles(project, sourceRoot))
  );

  assert.deepEqual(
    rows.filter(({ allowed }) => !allowed),
    []
  );
});

test("G3 follows machine creation and detects snapshot inspection through resolved types", () => {
  const pilotSelectors = `import type { Pilot } from "${importedFrom(selectors, review)}";
export const pilotValue = (snapshot: Pilot) => snapshot.context.value; // allow
export const reaches = (snapshot: Pilot, value: number) => snapshot.context.value >= value; // allow
export const curriedReaches = (value: number) => (snapshot: Pilot) => snapshot.context.value >= value; // allow
export const raw = (snapshot: Pilot) => snapshot; // allow
const privateProjection = (_snapshot: Pilot) => 42;
export const wrapped = (snapshot: Pilot) => privateProjection(snapshot); // allow
`;

  const fixtures = {
    [review]: `import { setupEffect } from "@xstate/effect";
import { Schema } from "effect";
import type { SnapshotFrom } from "xstate";
import { nestedMachine } from "${importedFrom(review, observer)}";
const makePilotMachine = () => setupEffect({ schemas: { context: Schema.Struct({ value: Schema.Finite }) } }).createMachine({
  id: "pilot", context: { value: 1 }, initial: "idle", states: { idle: {} }
});
export const pilotMachine = makePilotMachine();
export type Pilot = SnapshotFrom<typeof pilotMachine>;
const copiedObserver = nestedMachine.provide({}).provide({});
export const lookAtObserver = (snapshot: SnapshotFrom<typeof copiedObserver>) => snapshot.value; // deny
`,
    [selectors]: `${pilotSelectors}${existsSync(path.join(sourceRoot, selectors)) ? source(selectors) : ""}`,
    [observer]: `import { createMachine as makeMachine } from "xstate";
import type { SnapshotFrom } from "xstate";
import { pilotMachine } from "${importedFrom(observer, review)}";
import { pilotValue, raw } from "${importedFrom(observer, selectors)}";
export const nestedMachine = makeMachine({ id: "nested", initial: "resting", states: { resting: {} } }).provide({}).provide({});
export const own = (snapshot: SnapshotFrom<typeof nestedMachine>) => snapshot.value; // allow
const copiedPilot = pilotMachine.provide({}).provide({});
export const lookAtPilot = (snapshot: SnapshotFrom<typeof copiedPilot>) => snapshot.status; // deny
const projection = pilotValue;
export const readPilot = (snapshot: SnapshotFrom<typeof copiedPilot>) => projection(snapshot);
export const notAProjection = (snapshot: SnapshotFrom<typeof copiedPilot>) => raw(snapshot); // deny
`,
    [office]: `import { Effect, Option } from "effect";
import type { AnyMachineSnapshot } from "xstate";
export const makeOffice = <S extends AnyMachineSnapshot>(
  actor: { getSnapshot(): S }, spec: { readonly accepted: (snapshot: S) => number }
) => ({
  accepted: () => spec.accepted(actor.getSnapshot()),
  peek: <A>(select: (snapshot: S) => A) => select(actor.getSnapshot()),
  rawPeek: () => actor.getSnapshot(), // deny
  hiddenPeek: () => Effect.sync(() => Option.some(actor.getSnapshot())), // deny
});
export const unchecked = <S extends AnyMachineSnapshot, A>(snapshot: S, callback: (snapshot: S) => A) => callback(snapshot); // deny
export const checked = <S extends AnyMachineSnapshot, A>(snapshot: S, select: (snapshot: S) => A) => select(snapshot);
`,
    [outside]: `import { waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Effect, Schema } from "effect";
import type { AnyMachineSnapshot, SnapshotFrom } from "xstate";
import type { Plugin } from "@opencode/plugin";
import { curriedReaches, pilotValue, reaches } from "${importedFrom(outside, selectors)}";
import type { Pilot, pilotMachine } from "${importedFrom(outside, review)}";
import type { holdingMachine } from "${importedFrom(outside, holding)}";
import { holdingIsLive, snapshotRunning } from "${importedFrom(outside, leaseSelectors)}";
import { foreignPredicate } from "${importedFrom(outside, foreign)}";
import { checked, makeOffice } from "${importedFrom(outside, office)}";
const project = pilotValue;
const accepted = project;
export const office = (actor: { getSnapshot(): Pilot }) => makeOffice(actor, { accepted });
export const forged = (actor: { getSnapshot(): Pilot }) => makeOffice(actor, { accepted: () => 42 }); // deny
type Office = ReturnType<typeof office>;
export const closesOverSelection = (room: Office) => room.peek(project);
export const escapesThroughSelection = (room: Office) => room.peek(x => x); // deny
export const untypedSelection = (room: Office, handler: (s: unknown) => number) => room.peek(handler); // deny
const counterfeit: typeof pilotValue = () => 42;
export const notASelector = (snapshot: Pilot) => counterfeit(snapshot); // deny
export const arbitrary = (snapshot: Pilot, handler: (data: unknown) => number) => handler(snapshot); // deny
export const arbitrarySecond = (snapshot: Pilot, handler: (label: string, data: unknown) => number) => handler("inspect", snapshot); // deny
export const identity = (snapshot: Pilot) => Object.is(snapshot, snapshot);
const fakeIdentity: typeof Object.is = () => true;
export const fake = (snapshot: Pilot) => fakeIdentity(snapshot, snapshot); // deny
export const unrelated = (record: { status: string }, handler: (data: unknown) => number) => handler(record);
export const copy = (snapshot: Pilot) => ({ ...snapshot }); // deny
export const unpack = (box: { snapshot: Pilot }) => { const { snapshot: { status } } = box; return status; }; // deny
export const extract = ({ snapshot: { status } }: { snapshot: Pilot }) => status; // deny
export const entries = (snapshots: Iterable<Pilot>) => { for (const { status } of snapshots) { return status; } }; // deny
export const generic = <S extends AnyMachineSnapshot>(snapshot: S) => snapshot.value; // deny
export const schema = (snapshot: Pilot) => Schema.is(Schema.Struct({ status: Schema.Literal("active") }))(snapshot); // deny
const alias = snapshotRunning;
export const leaseRunning = (snapshot: Pilot) => alias(snapshot); // deny
export const realHoldingSelector = (snapshot: SnapshotFrom<typeof holdingMachine>) => holdingIsLive(snapshot);
export const reviewRunning = (snapshot: Pilot) => foreignPredicate(snapshot); // deny
export const read = (snapshot: Pilot) => checked(snapshot, pilotValue);
export const box = ({ snapshot }: { snapshot: Pilot }) => ({ snapshot }); // deny
export const curried = (snapshot: Pilot) => curriedReaches(1)(snapshot); // deny
export const projected = (snapshot: Pilot) => [reaches(snapshot, 1)];
export const rawArray = (snapshot: Pilot) => [snapshot]; // deny
export const stopped = (actor: EffectActor<typeof pilotMachine>) => waitFor(actor, () => false).pipe(Effect.ignore);
export const effectContext = Effect.context();
export const hostContext = (host: Plugin.Context, arg: Parameters<Plugin.Context["session"]["context"]>[0]) => host.session.context(arg);
export const match = (record: { matches: (s: string) => boolean }) => record.matches("ready");
`,
    [leaseSelectors]: `${source(leaseSelectors)}\nexport { activeStatus as snapshotRunning };\n`,
    [foreign]: `import { Schema } from "effect";
export const foreignPredicate = Schema.is(Schema.Struct({ status: Schema.Literal("active") }));
`,
  };

  const probes = [review, selectors, observer, office, outside] as const;

  const actual = withFixtures(fixtures, (project) =>
    [
      ...new Set(
        snapshotReads(project, sourceRoot, semanticFiles(project, sourceRoot))
          .filter(
            ({ file, line }) =>
              probes.some((probe) => probe === file) &&
              (file !== selectors || line < pilotSelectors.split("\n").length)
          )
          .map(({ file, line, allowed }) => `${file}:${line}:${allowed}`)
      ),
    ].toSorted()
  );

  const expected = probes
    .flatMap((file) =>
      fixtures[file].split("\n").flatMap((line, i) => {
        const marker = /\/\/ (?<rule>allow|deny)$/u.exec(line)?.groups?.rule;

        return marker ? [`${file}:${i + 1}:${marker === "allow"}`] : [];
      })
    )
    .toSorted();

  assert.deepEqual(actual, expected);
});
