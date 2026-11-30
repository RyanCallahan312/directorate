import assert from "node:assert/strict";

import { Predicate } from "effect";

const slots = {
  "bulletin@1": undefined,
  "claims@1": 1,
  "heard@1": 1,
  "inspect@1": 1,
  "lease@1": undefined,
  "owed-events@2": 2,
  "owed@1": 1,
  "permits@1": 1,
  "taps@1": 1,
} as const;

type Slot = keyof typeof slots;

export const slotDescriptor = (slot: Slot) =>
  Object.getOwnPropertyDescriptor(
    globalThis,
    Symbol.for(`@rc312/opencode-directorate/${slot}`)
  );

const slotValue = (slot: Slot) => {
  const value: unknown = slotDescriptor(slot)?.value;

  return value;
};

export const slotField = (slot: Slot, field: string) => {
  const value = slotValue(slot);
  assert.ok(Predicate.hasProperty(value, field), `${slot}.${field} exists`);

  return value[field];
};

export const slotMap = (
  slot: Slot,
  field: string
): ReadonlyMap<unknown, unknown> => {
  const map = slotField(slot, field);
  assert.ok(map instanceof Map, `${slot}.${field} is a native Map`);

  return map;
};

export const assertUninstalled = () => {
  for (const slot of Object.keys(slots)) {
    assert.ok(Object.hasOwn(slots, slot));
    assert.equal(
      Object.hasOwn(
        globalThis,
        Symbol.for(`@rc312/opencode-directorate/${slot}`)
      ),
      false,
      `${slot} is not installed before loading either copy`
    );
  }
};

export const assertInstalled = (slot: Slot) => {
  const installed = slotDescriptor(slot);
  assert.ok(installed, `${slot} is installed`);
  assert.deepEqual(
    [installed.writable, installed.enumerable, installed.configurable],
    slot === "lease@1" ? [true, true, true] : [false, false, false],
    `${slot} install flags`
  );

  if (slot === "bulletin@1") {
    assert.ok(slotValue(slot) instanceof Map, "bulletin is a native Map");
  } else if (slot !== "lease@1") {
    assert.equal(slotField(slot, "layout"), slots[slot], `${slot} layout`);
  }
};

export const checkInstallations = () => {
  const names = Object.keys(slots).filter((name): name is Slot =>
    Object.hasOwn(slots, name)
  );

  const installed = names.map((name) => {
    assertInstalled(name);

    return slotValue(name);
  });

  return () => {
    for (const [i, name] of names.entries()) {
      assert.equal(slotValue(name), installed[i], `${name} was not replaced`);
    }
  };
};
