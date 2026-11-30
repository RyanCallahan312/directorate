import { Predicate } from "effect";

const INSPECT = Symbol.for("@rc312/opencode-directorate/inspect@1");

const freshInspection = () => ({
  deadLetters: 0,
  layout: 1,
  settled: new Map<string, () => boolean>(),
});

type Inspection = ReturnType<typeof freshInspection>;

const isInspection = (u: unknown): u is Inspection =>
  Predicate.hasProperty(u, "layout") && u.layout === 1;

export const inspection = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, INSPECT)?.value;

  if (isInspection(found)) {
    return found;
  }

  const made = freshInspection();
  Object.defineProperty(globalThis, INSPECT, { value: made });

  return made;
};
