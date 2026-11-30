import { Predicate } from "effect";

export interface LeaseHolding {
  readonly onLost: (listener: () => void) => () => void;
  readonly ready: () => Promise<boolean>;
  readonly release: () => Promise<void>;
  readonly released: () => Promise<void>;
  readonly retain: () => boolean;
  readonly token: () => string;
}

const SLOT = Symbol.for("@rc312/opencode-directorate/lease@1");

export const holdingKey = (pid: number, root: string) => `${pid}:${root}`;

const isLeaseRegistry = (
  found: unknown
): found is Record<string, LeaseHolding> => Predicate.isObject(found);

const registryIn = (scope: typeof globalThis) =>
  Predicate.hasProperty(scope, SLOT) && isLeaseRegistry(scope[SLOT])
    ? scope[SLOT]
    : undefined;

export const leaseRegistry = () => {
  const found = registryIn(globalThis);

  if (found !== undefined) {
    return found;
  }

  const made: Record<string, LeaseHolding> = {};

  Reflect.set(globalThis, SLOT, made);

  return made;
};
