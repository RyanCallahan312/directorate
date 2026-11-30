import { Schema } from "effect";

/** How many host event ids the process remembers, so an event two activations both hear is handled once. */
const HEARD_KEPT = 512;

const HEARD = Symbol.for("@rc312/opencode-directorate/heard@1");

const freshHeard = () => ({
  ids: new Set<string>(),
  layout: 1,
  order: Array.of<string>(),
});

type Heard = ReturnType<typeof freshHeard>;

const isHeard = (u: unknown): u is Heard =>
  Schema.is(Schema.Struct({ layout: Schema.Literal(1) }))(u);

const heard = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, HEARD)?.value;

  if (isHeard(found)) {
    return found;
  }

  const made = freshHeard();
  Object.defineProperty(globalThis, HEARD, { value: made });

  return made;
};

export const firstHearing = (id: string) => {
  const ring = heard();

  if (ring.ids.has(id)) {
    return false;
  }

  ring.ids.add(id);
  ring.order.push(id);

  for (const old of ring.order.splice(
    0,
    Math.max(0, ring.order.length - HEARD_KEPT)
  )) {
    ring.ids.delete(old);
  }

  return true;
};
