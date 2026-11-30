import { Context, Effect, Layer } from "effect";

import type { SealId } from "../seal/seal-id.ts";
import { claimsTable } from "./claims-table.ts";
import type { ClaimsTable } from "./claims-table.ts";
import type { SessionId } from "./host-id.ts";
import { retainNewest } from "./retained-entries.ts";

export const sessionHintsOf = (
  table: Pick<ClaimsTable, "parents" | "seals">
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
  /** Records that `child` was created by `parent`; the oldest hints go past a few thousand. */
  hintParent: (child: SessionId, parent: SessionId) =>
    Effect.sync(() => {
      retainNewest(table.parents, child, parent);
    }),
  /** Records that `session` works on `seal`; the oldest hints go past a few thousand. */
  hintSeal: (session: SessionId, seal: SealId) =>
    Effect.sync(() => {
      retainNewest(table.seals, session, seal);
    }),
  /** The parent `child` was created by, if a hint recorded it. */
  parentHint: (child: SessionId) => Effect.sync(() => table.parents.get(child)),
  rehintSeal: (session: SessionId, seal: SealId) =>
    Effect.sync(() => {
      if (!table.seals.has(session)) {
        retainNewest(table.seals, session, seal);
      }
    }),
  /** The seal a hint says `session` works on, if any. */
  sealHint: (session: SessionId) => Effect.sync(() => table.seals.get(session)),
  /** Every session → seal hint now: the seals some session of the process is bound to. */
  sealHints: Effect.sync(() => new Map(table.seals)),
});

export class SessionHints extends Context.Service<
  SessionHints,
  ReturnType<typeof sessionHintsOf>
>()("directorate/SessionHints") {
  static readonly layer = Layer.sync(SessionHints, () =>
    sessionHintsOf(claimsTable())
  );
}
