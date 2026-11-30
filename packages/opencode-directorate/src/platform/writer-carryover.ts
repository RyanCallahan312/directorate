import { Context, Effect, Layer, Predicate } from "effect";

import type { SealId } from "../seal/seal-id.ts";
import type { ClaimKey } from "./claims.ts";
import { RETAINED_ENTRIES, retainNewest } from "./retained-entries.ts";

const OWED = Symbol.for("@rc312/opencode-directorate/owed@1");

const freshOwed = () => {
  const writerCarryover = {
    /** Subagent call → the seal it was launched for, a hint until the call returns. */
    launches: new Map<string, SealId>(),
    layout: 1,
    /** Claim key → what its last writer handed its next one, encoded as text by the family that reads it. */
    left: new Map<string, string>(),
    /** Claim keys whose next writer reconciles as it comes up. */
    reconcile: new Set<string>(),
  };

  return writerCarryover;
};

type Owed = ReturnType<typeof freshOwed>;

const isOwed = (value: unknown): value is Owed =>
  Predicate.hasProperty(value, "layout") && value.layout === 1;

/** The process's owed table, installed by the first copy that asks: fixed on `globalThis`, never replaced. */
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
  /** Leaves `text` for `key`'s next writer in the process, replacing what was left before. */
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
  /** The seal subagent call `call` was launched for, if a hint still says so; the hint goes with the answer. */
  takeLaunchHint: (call: string) => takeEntry(owed.launches, call),
  /** What `key`'s last writer left for the writer coming up, taking it. */
  takeLeft: (key: ClaimKey) => takeEntry(owed.left, key),
  /** Whether `key` is owed a reconciliation, taking the mark: the writer coming up reconciles it. */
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
