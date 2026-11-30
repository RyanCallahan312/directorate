import assert from "node:assert/strict";
import { test } from "node:test";

import {
  importedFrom,
  source,
  sourceRoot,
  withFixtures,
} from "./architecture-semantic-fixtures.ts";
import { semanticFiles } from "./architecture-semantic-project.ts";
import { snapshotReads } from "./architecture-semantic-snapshots.ts";

const review = "workflow/review/machine/pilot.ts";
const observer = "workflow/review/observer/machine/regions/pilot.ts";
const outside = "workflow/review/snapshot-surface.ts";
const lease = "records/lease.ts";
const bureau = "workflow/review/bureau.ts";

test("G3 follows machine creation and detects snapshot inspection through resolved types", () => {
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
export const pilotValue = (snapshot: Pilot) => snapshot.context.value; // allow
const copiedObserver = nestedMachine.provide({}).provide({});
export const lookAtObserver = (snapshot: SnapshotFrom<typeof copiedObserver>) => snapshot.value; // deny
`,
    [observer]: `import { createMachine as makeMachine } from "xstate";
import type { SnapshotFrom } from "xstate";
import { pilotMachine, pilotValue } from "${importedFrom(observer, review)}";
export const nestedMachine = makeMachine({ id: "nested", initial: "resting", states: { resting: {} } }).provide({}).provide({});
export const own = (snapshot: SnapshotFrom<typeof nestedMachine>) => snapshot.value; // allow
const copiedPilot = pilotMachine.provide({}).provide({});
export const lookAtPilot = (snapshot: SnapshotFrom<typeof copiedPilot>) => snapshot.status; // deny
export const readPilot = (snapshot: SnapshotFrom<typeof copiedPilot>) => pilotValue(snapshot);
`,
    [outside]: `import { Effect, Schema } from "effect";
import type { AnyMachineSnapshot } from "xstate";
import type { Plugin } from "@opencode/plugin";
import { pilotValue } from "${importedFrom(outside, review)}";
import type { Pilot } from "${importedFrom(outside, review)}";
import { snapshotRunning } from "${importedFrom(outside, lease)}";
import { snapshotRunning as bureauRunning } from "${importedFrom(outside, bureau)}";
export const copy = (snapshot: Pilot) => ({ ...snapshot }); // deny
export const unpack = (box: { snapshot: Pilot }) => { const { snapshot: { status } } = box; return status; }; // deny
export const extract = ({ snapshot: { status } }: { snapshot: Pilot }) => status; // deny
export const entries = (snapshots: Iterable<Pilot>) => { for (const { status } of snapshots) { return status; } }; // deny
export const generic = <S extends AnyMachineSnapshot>(snapshot: S) => snapshot.value; // deny
export const schema = (snapshot: Pilot) => Schema.is(Schema.Struct({ status: Schema.Literal("active") }))(snapshot); // deny
const alias = snapshotRunning;
export const leaseRunning = (snapshot: Pilot) => alias(snapshot); // deny
export const reviewRunning = (snapshot: Pilot) => bureauRunning(snapshot); // deny
export const pick = <S extends AnyMachineSnapshot, A>(snapshot: S, select: (s: S) => A) => select(snapshot);
export const read = (snapshot: Pilot) => pick(snapshot, pilotValue);
export const box = ({ snapshot }: { snapshot: Pilot }) => ({ snapshot });
export const effectContext = Effect.context();
export const hostContext = (host: Plugin.Context, arg: Parameters<Plugin.Context["session"]["context"]>[0]) => host.session.context(arg);
export const match = (record: { matches: (s: string) => boolean }) => record.matches("ready");
`,
    [lease]: `${source(lease)}\nexport { isRunning as snapshotRunning };\n`,
    [bureau]: `${source(bureau)}\nexport { isRunning as snapshotRunning };\n`,
  };

  const probes = [review, observer, outside] as const;

  const actual = withFixtures(fixtures, (project) =>
    snapshotReads(project, sourceRoot, semanticFiles(project, sourceRoot))
      .filter(({ file }) => probes.some((probe) => probe === file))
      .map(({ file, line, allowed }) => `${file}:${line}:${allowed}`)
      .toSorted()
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
