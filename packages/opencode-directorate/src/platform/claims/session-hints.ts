import { Context, Effect, Layer, Option } from "effect";

import { claimsTable, LaunchHint } from "#platform/claims/claims-table.ts";
import type { ClaimsTable } from "#platform/claims/claims-table.ts";
import type { CallId, SessionId } from "#platform/host-id.ts";
import type { SealId } from "#seal/seal-id.ts";

export { LaunchHint } from "#platform/claims/claims-table.ts";

const RETAINED_ENTRIES = 4096;

const retainNewest = <K, V>(entries: Map<K, V>, key: K, value: V) => {
  entries.delete(key);
  entries.set(key, value);

  for (const oldest of entries.keys()) {
    if (entries.size <= RETAINED_ENTRIES) {
      break;
    }

    entries.delete(oldest);
  }
};

export const sessionHintsOf = (
  table: Pick<ClaimsTable, "launches" | "parents" | "seals">
) => ({
  dropParentHint: (child: SessionId) =>
    Effect.sync(() => {
      table.parents.delete(child);
    }),
  dropSealHint: (session: SessionId, seal: SealId) =>
    Effect.sync(() => {
      if (table.seals.get(session) === seal) {
        table.seals.delete(session);
      }
    }),
  hintLaunch: (call: CallId, seal: SealId, session: SessionId) =>
    Effect.sync(() => {
      retainNewest(table.launches, call, LaunchHint.make({ seal, session }));
    }),
  hintParent: (child: SessionId, parent: SessionId) =>
    Effect.sync(() => {
      retainNewest(table.parents, child, parent);
    }),
  hintSeal: (session: SessionId, seal: SealId) =>
    Effect.sync(() => {
      retainNewest(table.seals, session, seal);
    }),
  parentHint: (child: SessionId) => Effect.sync(() => table.parents.get(child)),
  rehintSeal: (session: SessionId, seal: SealId) =>
    Effect.sync(() => {
      if (!table.seals.has(session)) {
        retainNewest(table.seals, session, seal);
      }
    }),
  sealHint: (session: SessionId) => Effect.sync(() => table.seals.get(session)),
  sealHints: Effect.sync(() => new Map(table.seals)),
  takeLaunchHint: (call: CallId) =>
    Effect.sync(() => {
      const hint = table.launches.get(call);
      table.launches.delete(call);

      return Option.fromUndefinedOr(hint);
    }),
});

export class SessionHints extends Context.Service<
  SessionHints,
  ReturnType<typeof sessionHintsOf>
>()("directorate/SessionHints") {
  static readonly make = Effect.sync(() => sessionHintsOf(claimsTable()));
  static readonly layer = Layer.effect(this, this.make);
}
