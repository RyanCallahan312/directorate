import { Context, Effect, Layer } from "effect";

import type { ClaimKey } from "./claims.ts";

const BULLETIN = Symbol.for("@rc312/opencode-directorate/bulletin@1");

const bulletins = (): Map<string, Set<() => void>> => {
  const found: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    BULLETIN
  )?.value;

  if (found instanceof Map) {
    return found;
  }

  const changeBulletin = new Map<string, Set<() => void>>();
  Object.defineProperty(globalThis, BULLETIN, { value: changeBulletin });

  return changeBulletin;
};

export const bulletinService = {
  announce: (key: ClaimKey) =>
    Effect.sync(() => {
      for (const listener of bulletins().get(key) ?? []) {
        try {
          listener();
        } catch {
          continue;
        }
      }
    }),
  subscribe: (key: ClaimKey, listener: () => void) => {
    // Each subscription is its own entry, so one listener subscribed twice is unsubscribed once per thunk.
    const entry = () => listener();

    return Effect.sync(() => {
      const table = bulletins();
      const changeBulletin = table.get(key) ?? new Set<() => void>();

      changeBulletin.add(entry);
      table.set(key, changeBulletin);

      return () => {
        changeBulletin.delete(entry);

        if (changeBulletin.size === 0 && table.get(key) === changeBulletin) {
          table.delete(key);
        }
      };
    });
  },
};

export class ChangeBulletin extends Context.Service<
  ChangeBulletin,
  typeof bulletinService
>()("directorate/ChangeBulletin") {
  static readonly layer = Layer.succeed(ChangeBulletin, bulletinService);
}
