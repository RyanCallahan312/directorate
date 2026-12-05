import { Context, Effect, Layer, Schema } from "effect";
import type { Option } from "effect";

import { claimsTable } from "#platform/claims/claims-table.ts";
import type { ClaimsTable } from "#platform/claims/claims-table.ts";
import { SessionIdSchema } from "#platform/host-id.ts";
import type { CallId, SessionId } from "#platform/host-id.ts";
import { SealIdSchema } from "#seal/seal-id.ts";
import type { SealId } from "#seal/seal-id.ts";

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

export class LaunchHint extends Schema.Class<
  LaunchHint,
  { readonly brand: unique symbol }
>("directorate/LaunchHint")({
  seal: SealIdSchema,
  session: SessionIdSchema,
}) {}

const decodeLaunch = Schema.decodeUnknownOption(LaunchHint);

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
  hintParent: (child: SessionId, parent: SessionId) =>
    Effect.sync(() => {
      retainNewest(table.parents, child, parent);
    }),
  hintLaunch: (call: CallId, seal: SealId, session: SessionId) =>
    Effect.sync(() => {
      retainNewest(table.launches, call, { seal, session });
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
  takeLaunchHint: (call: CallId): Effect.Effect<Option.Option<LaunchHint>> =>
    Effect.sync(() => {
      const hint = table.launches.get(call);
      table.launches.delete(call);

      return decodeLaunch(hint);
    }),
});

export class SessionHints extends Context.Service<
  SessionHints,
  ReturnType<typeof sessionHintsOf>
>()("directorate/SessionHints") {
  static readonly layer = Layer.sync(SessionHints, () =>
    sessionHintsOf(claimsTable())
  );
}
