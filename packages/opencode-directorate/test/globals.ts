// The plugin's shared process tables, between tests: every activation shares them, so a test that leaves something in
// one hands it to the next test of its file. `verifyGlobals` runs after each test (from `verifyLogs`, which every test
// file's `afterEach` runs once its activations have closed): a table that holds what only a live activation or writer
// may hold (a claim, a fence, a bulletin listener, a process permit, a lease holding, a tapping activation, an open
// activation's quiescence probe) fails the test that leaked it; the tables of plain data a stopped activation leaves
// behind by design (session and launch hints, heard event ids) are emptied, so no test sees another's.
import { bulletinTable } from "../src/platform/claims/change-bulletin.ts";
import { claimsTable } from "../src/platform/claims/claims-table.ts";
import { inspection } from "../src/platform/mailroom/inspect.ts";
import { permitsTable } from "../src/platform/permits.ts";
import { heardTable } from "../src/platform/station/heard.ts";
import { tapsTable } from "../src/platform/station/taps.ts";
import {
  holdingUserCount,
  leaseRegistry,
} from "../src/records/lease/registry.ts";
import { runPromise } from "./memory-log.ts";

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
    bulletin: [...bulletinTable()].map(([id, listeners]) => ({
      id,
      count: listeners.size,
    })),
    claims: [
      ...[...claims.holders].map(([id, owner]) => ({
        id: `holders: ${id}`,
        owners: [owner],
        count: 1,
      })),
      ...[...claims.fenced].map((id) => ({ id: `fenced: ${id}`, count: 1 })),
    ],
    inspection: [...inspection().settled.keys()].map((id) => ({
      id,
      count: 1,
    })),
    lease: [...leaseRegistry()].map(([id, holding]) => ({
      id,
      owners: [holding.token],
      count: holding[holdingUserCount],
    })),
    permits: [...permitsTable()].map(([id, permit]) => ({
      id,
      count: permit.users,
    })),
    taps: [...tapsTable()].map(([id, owners]) => ({
      id,
      owners: [...owners],
      count: owners.length,
    })),
  };
};

/** Whether no writer or activation holds anything in the shared tables. This does not await lease I/O. */
export const nothingLive = () =>
  bulletinTable().size === 0 &&
  claimsTable().holders.size === 0 &&
  claimsTable().fenced.size === 0 &&
  inspection().settled.size === 0 &&
  leaseRegistry().size === 0 &&
  permitsTable().size === 0 &&
  tapsTable().size === 0;

/** Run every teardown step in order, retaining the first failure and any later ones. */
export const runChecks = async (
  ...checks: readonly (() => void | Promise<void>)[]
) => {
  const failures: unknown[] = [];

  const run = async (index: number): Promise<void> => {
    const check = checks[index];

    if (check === undefined) {
      return;
    }

    try {
      await check();
    } catch (error) {
      failures.push(error);
    }

    await run(index + 1);
  };

  await run(0);

  if (failures.length === 1) {
    throw failures[0];
  }

  if (failures.length > 1) {
    throw new AggregateError(failures, failures.map(String).join("\n"));
  }
};

/**
 * Fails the test if it left a claim, a fence, a bulletin listener, a process permit, a lease holding, a tapping
 * activation, or an open activation's probe; then empties the hints and heard event ids, so the next test starts clean.
 */
export const verifyGlobals = async () => {
  const left = liveEntries();
  const claims = claimsTable();
  const holdings = [...leaseRegistry().values()];

  const leaks = Object.entries(left).flatMap(([family, entries]) =>
    entries.map((entry) => `${family}: ${JSON.stringify(entry)}`)
  );

  await runChecks(
    () => {
      if (leaks.length > 0) {
        throw new Error(
          `The test left live entries in shared tables:\n${leaks.join("\n")}`
        );
      }
    },
    // A leaked permit must not block the lease's release from taking its lock.
    () => {
      permitsTable().clear();
    },
    // A holding owns an actor and possibly an on-disk lease. Give every
    // retained user its normal release before removing the registry entries.
    ...holdings.flatMap((holding) =>
      Array.from({ length: holding[holdingUserCount] }, () => async () => {
        await runPromise(holding.release);
      })
    ),
    () => {
      claims.holders.clear();
      claims.fenced.clear();
      bulletinTable().clear();
      inspection().settled.clear();
      leaseRegistry().clear();
      permitsTable().clear();
      tapsTable().clear();

      claims.seals.clear();
      claims.parents.clear();
      claims.launches.clear();
      heardTable().clear();
    }
  );
};
