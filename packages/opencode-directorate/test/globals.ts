// The plugin's shared process tables, between tests: every activation shares them, so a test that leaves something in
// one hands it to the next test of its file. `verifyGlobals` runs after each test (from `verifyLogs`, which every test
// file's `afterEach` runs once its activations have closed): a table that holds what only a live activation or writer
// may hold (a claim, a fence, a bulletin listener, a process permit, a lease holding, a tapping activation, an open
// activation's quiescence probe) fails the test that leaked it; the tables of plain data a stopped activation leaves
// behind by design (session and launch hints, heard event ids) are emptied, so no test sees another's.
import assert from "node:assert/strict";

import { bulletinTable } from "../src/platform/claims/change-bulletin.ts";
import { claimsTable } from "../src/platform/claims/claims-table.ts";
import { inspection } from "../src/platform/mailroom/inspect.ts";
import { permitsTable } from "../src/platform/permits.ts";
import { heardTable } from "../src/platform/station/heard.ts";
import { tapsTable } from "../src/platform/station/taps.ts";
import { leaseRegistry } from "../src/records/lease/registry.ts";

export const inspectionDeadLetters = () => inspection().deadLetters;

export const inspectionQuiet = () => {
  for (const probe of inspection().settled.values()) {
    if (!probe()) {
      return false;
    }
  }

  return true;
};

/** What only a live writer or activation may hold in the shared tables now, by table. */
const liveEntries = () => {
  const claims = claimsTable();

  return {
    bulletin: [...bulletinTable().keys()].map((key) => `entries: ${key}`),
    claims: [
      ...[...claims.holders.keys()].map((key) => `holders: ${key}`),
      ...[...claims.fenced.keys()].map((key) => `fenced: ${key}`),
    ],
    inspection: [...inspection().settled.keys()].map(
      (key) => `settled: ${key}`
    ),
    lease: [...leaseRegistry().keys()],
    permits: [...permitsTable().keys()].map((key) => `permits: ${key}`),
    taps: [...tapsTable().keys()].map((key) => `locations: ${key}`),
  };
};

/** Whether no writer or activation holds anything in the shared tables. This does not await lease I/O. */
export const nothingLive = () =>
  Object.values(liveEntries()).every((keys) => keys.length === 0);

/**
 * Fails the test if it left a claim, a fence, a bulletin listener, a process permit, a lease holding, a tapping
 * activation, or an open activation's probe; then empties the hints and heard event ids, so the next test starts clean.
 */
export const verifyGlobals = () => {
  const left = liveEntries();
  const claims = claimsTable();

  // A leak fails this test once, not every later one as well.
  claims.holders.clear();
  claims.fenced.clear();
  bulletinTable().clear();
  permitsTable().clear();
  tapsTable().clear();

  claims.seals.clear();
  claims.parents.clear();
  claims.launches.clear();
  heardTable().clear();

  assert.deepEqual(
    left,
    {
      bulletin: [],
      claims: [],
      inspection: [],
      lease: [],
      permits: [],
      taps: [],
    },
    "the test left a live writer's or activation's entry in a shared table (a leak into the next test)"
  );
};
