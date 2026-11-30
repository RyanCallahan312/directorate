import { Predicate } from "effect";

/** Where every module copy in the process records its Mailrooms' telemetry; the version names the shape. */
const INSPECT = Symbol.for("@rc312/opencode-directorate/inspect@1");

/**
 * The process's Mailroom telemetry, plain data and thunks only: how many events any activation's actors could not
 * deliver, and each open activation's synchronous quiescence probe, by epoch.
 */
const freshInspection = () => ({
  deadLetters: 0,
  layout: 1,
  settled: new Map<string, () => boolean>(),
});

type Inspection = ReturnType<typeof freshInspection>;

const isInspection = (u: unknown): u is Inspection =>
  Predicate.hasProperty(u, "layout") && u.layout === 1;

/** The process's telemetry, installed by the first copy that asks: fixed on `globalThis`, never replaced. */
export const inspection = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, INSPECT)?.value;

  if (isInspection(found)) {
    return found;
  }

  const made = freshInspection();
  Object.defineProperty(globalThis, INSPECT, { value: made });

  return made;
};
