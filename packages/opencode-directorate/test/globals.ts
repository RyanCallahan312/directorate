// The plugin's process-wide tables on `globalThis`, between tests: every module copy of the plugin shares them, so a test
// that leaves something in one hands it to the next test of its file. `verifyGlobals` runs after each test (from
// `verifyLogs`, which every test file's `afterEach` runs once its activations have closed): a table that holds what only
// a live activation or writer may hold (a claim, a fence, a handover, a bulletin listener, a process permit, a lease
// holding, a tapping activation, an open activation's quiescence probe) fails the test that leaked it; the tables of
// plain data a stopped activation leaves behind by design (session and launch hints, what a stopped writer left owed,
// the owed events, the heard event ids) are emptied, so no test sees another's.
import assert from "node:assert/strict";

import { Predicate } from "effect";

/** One collection field of a table: a Map, a Set, or an array. */
type Collection = Map<unknown, unknown> | Set<unknown> | unknown[];

const inspectionSlot = Symbol.for("@rc312/opencode-directorate/inspect@1");

const readInspection = () => {
  const descriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    inspectionSlot
  );

  if (!descriptor) {
    return;
  }

  const value: unknown = descriptor.value;
  assert.ok(
    Predicate.hasProperty(value, "layout") && value.layout === 1,
    "inspect@1.layout must be 1"
  );
  assert.ok(
    Predicate.hasProperty(value, "deadLetters") &&
      Predicate.isNumber(value.deadLetters) &&
      Number.isSafeInteger(value.deadLetters) &&
      value.deadLetters >= 0,
    "inspect@1.deadLetters must be a nonnegative integer"
  );
  assert.ok(
    Predicate.hasProperty(value, "settled") && value.settled instanceof Map,
    "inspect@1.settled must be a native Map"
  );

  const { deadLetters, settled } = value;

  return { deadLetters, settled };
};

const checkProbes = (
  settled: ReadonlyMap<unknown, unknown>,
  evaluate: boolean
) => {
  let quiet = true;

  for (const [epoch, probe] of settled) {
    assert.ok(
      Predicate.isString(epoch),
      "inspect@1.settled epoch must be a string"
    );
    assert.ok(
      Predicate.isFunction(probe),
      `inspect@1.settled probe for ${epoch} must be a function`
    );

    // A busy probe short-circuits calls, not validation of the remaining entries.
    if (evaluate && quiet) {
      const result: unknown = probe();
      assert.ok(
        Predicate.isBoolean(result),
        `inspect@1.settled probe for ${epoch} must return boolean`
      );
      quiet = result;
    }
  }

  return quiet;
};

export const inspectionDeadLetters = () => {
  const found = readInspection();

  if (!found) {
    return 0;
  }

  checkProbes(found.settled, false);

  return found.deadLetters;
};

export const inspectionQuiet = () => {
  const found = readInspection();

  return found === undefined || checkProbes(found.settled, true);
};

const isCollection = (value: unknown): value is Collection =>
  value instanceof Map || value instanceof Set || Array.isArray(value);

/**
 * The collection fields of the table a module copy installed under `@rc312/opencode-directorate/<name>`, by field name;
 * a table that is itself a Map (the bulletin) is its one field, `entries`.
 */
const fieldsOf = (name: string): ReadonlyMap<string, Collection> => {
  const found: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    Symbol.for(`@rc312/opencode-directorate/${name}`)
  )?.value;

  if (found instanceof Map) {
    return new Map([["entries", found]]);
  }

  return new Map(
    Predicate.isObject(found)
      ? Object.entries(found).flatMap(([field, value]) =>
          isCollection(value) ? [[field, value] as const] : []
        )
      : []
  );
};

/** The keys a table holds now (each `<field>: <key>`), in the fields named; every own key for a plain record table. */
const keysOf = (name: string, fields: readonly string[]) => {
  const found = fieldsOf(name);

  return fields.flatMap((field) => {
    const value = found.get(field);

    return value === undefined || Array.isArray(value)
      ? []
      : [...value.keys()].map((key) => `${field}: ${String(key)}`);
  });
};

/** Empties the fields named of a table. */
const empty = (name: string, fields: readonly string[]) => {
  const found = fieldsOf(name);

  for (const field of fields) {
    const value = found.get(field);

    if (Array.isArray(value)) {
      value.splice(0);
    } else {
      value?.clear();
    }
  }
};

/** The lease registry, keyed `<pid>:<root>`. */
const leaseRegistry = () => {
  const found: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    Symbol.for("@rc312/opencode-directorate/lease@1")
  )?.value;

  return Predicate.isObject(found) ? found : {};
};

/**
 * Capture these while the leases are held: the last user removes a holding from the registry before it vacates
 * the lease file. An empty registry is not a barrier for that filesystem work.
 */
export const leaseReleases = () => {
  const registry = leaseRegistry();

  return Object.keys(registry).map((key) => {
    const holding: unknown = Object.getOwnPropertyDescriptor(
      registry,
      key
    )?.value;

    assert.ok(
      Predicate.hasProperty(holding, "released") &&
        Predicate.isFunction(holding.released)
    );

    const released: unknown = holding.released();
    assert.ok(released instanceof Promise);

    return released;
  });
};

const LIVE_CLAIMS = ["holders", "epochs", "yields", "yielding", "fenced"];

/** What only a live writer or activation may hold in the process-wide tables now, by table. */
const liveEntries = () => ({
  bulletin: keysOf("bulletin@1", ["entries"]),
  claims: keysOf("claims@1", LIVE_CLAIMS),
  inspection: keysOf("inspect@1", ["settled"]),
  lease: Object.keys(leaseRegistry()),
  permits: keysOf("permits@1", ["tails", "users"]),
  taps: keysOf("taps@1", ["locations"]),
});

/** Whether no writer or activation holds anything in the process-wide tables. This does not await lease I/O. */
export const nothingLive = () =>
  Object.values(liveEntries()).every((keys) => keys.length === 0);

/**
 * Fails the test if it left a claim, a fence, a handover, a bulletin listener, a process permit, a lease holding, a
 * tapping activation, or an open activation's probe; then empties the hints, the owed tables, the owed events, and the
 * heard event ids, so the next test starts from none.
 */
export const verifyGlobals = () => {
  const left = liveEntries();

  // A leak fails this test once, not every later one as well.
  empty("claims@1", LIVE_CLAIMS);
  empty("bulletin@1", ["entries"]);
  empty("permits@1", ["tails", "users"]);
  empty("taps@1", ["locations"]);

  empty("claims@1", ["seals", "parents"]);
  empty("owed@1", ["launches", "left", "reconcile"]);
  empty("owed-events@2", ["entries"]);
  empty("heard@1", ["ids", "order"]);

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
    "the test left a live writer's or activation's entry in a process-wide table (a leak into the next test)"
  );
};
