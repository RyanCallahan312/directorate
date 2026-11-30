import { Context, Effect, Layer, Predicate } from "effect";

import type { SealId } from "../seal/seal-id.ts";
import type { ClaimKey } from "./claims.ts";
import { RETAINED_ENTRIES, retainNewest } from "./retained-entries.ts";

const OWED = Symbol.for("@rc312/opencode-directorate/owed@1");

const freshOwed = () => {
  const writerCarryover = {
    launches: new Map<string, SealId>(),
    layout: 1,
    left: new Map<string, string>(),
    reconcile: new Set<string>(),
  };

  return writerCarryover;
};

type Owed = ReturnType<typeof freshOwed>;

const isOwed = (value: unknown): value is Owed =>
  Predicate.hasProperty(value, "layout") && value.layout === 1;

const owedTable = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, OWED)?.value;

  if (isOwed(found)) {
    return found;
  }

  const made = freshOwed();
  Object.defineProperty(globalThis, OWED, { value: made });

  return made;
};

const takeEntry = <K, V>(entries: Map<K, V>, key: K) =>
  Effect.sync(() => {
    const entry = entries.get(key);
    entries.delete(key);

    return entry;
  });

const carryoverOver = (owed: Owed) => ({
  hintLaunch: (call: string, seal: SealId) =>
    Effect.sync(() => {
      retainNewest(owed.launches, call, seal);
    }),
  leave: (key: ClaimKey, text: string) =>
    Effect.sync(() => {
      retainNewest(owed.left, key, text);
    }),
  oweReconcile: (key: ClaimKey) =>
    Effect.sync(() => {
      owed.reconcile.add(key);

      for (const oldest of owed.reconcile) {
        if (owed.reconcile.size <= RETAINED_ENTRIES) {
          break;
        }

        owed.reconcile.delete(oldest);
      }
    }),
  takeLaunchHint: (call: string) => takeEntry(owed.launches, call),
  takeLeft: (key: ClaimKey) => takeEntry(owed.left, key),
  takeReconcile: (key: ClaimKey) =>
    Effect.sync(() => owed.reconcile.delete(key)),
});

export const writerCarryoverOf = () => carryoverOver(owedTable());

export class WriterCarryover extends Context.Service<
  WriterCarryover,
  ReturnType<typeof writerCarryoverOf>
>()("directorate/WriterCarryover") {
  static readonly layer = Layer.sync(WriterCarryover, writerCarryoverOf);
}
