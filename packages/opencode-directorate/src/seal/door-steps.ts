import { Effect } from "effect";

import type { SessionId } from "../platform/host-id.ts";
import type { ToolCatalog } from "../platform/platform.ts";
import type { Records } from "../records/records.ts";
import { budget } from "../workflow/review/window.ts";
import {
  admit,
  AdmissionFactsSchema,
  isToolCall,
  runsAndCommits,
  skipsBody,
} from "./door.ts";
import type { Revision, Writer } from "./door.ts";
import type { Seal } from "./record.ts";
import type { SealId } from "./seal-id.ts";

export const doorSteps = (
  store: Pick<Records["Service"], "commit" | "load" | "loadLedger">,
  catalog: Pick<ToolCatalog["Service"], "keeps">,
  attend: (sessionID: SessionId, seal: Seal) => Effect.Effect<Seal>
) => {
  const sealFor = Effect.fn("Sessions.sealFor")(function* sealFor(
    sessionID: SessionId,
    sealId: SealId
  ) {
    return yield* attend(sessionID, yield* store.load(sealId));
  });

  const admitted = Effect.fnUntraced(function* admitted(
    seal: Seal,
    writer: Writer
  ) {
    const facts = AdmissionFactsSchema.make({
      keeps: isToolCall(writer)
        ? yield* catalog.keeps(writer.actor.agent, writer.tool)
        : true,
      phase: (yield* budget(seal.window)).phase,
    });

    return yield* Effect.fromResult(admit(seal, writer, facts));
  });

  const persist = (sealId: SealId, revision: Revision<unknown>) =>
    store.commit(sealId, revision);

  const loaded = (sealId: SealId, writer: Writer) =>
    isToolCall(writer)
      ? sealFor(writer.actor.session, sealId)
      : store.load(sealId);

  const reviewOf = (
    seal: Seal,
    save: (
      revision: Revision<undefined>
    ) => Effect.Effect<unknown, Effect.Error<ReturnType<typeof persist>>>
  ) => ({
    checkpoint: (next: Seal) =>
      save({ out: undefined, seal: next }).pipe(Effect.asVoid),
    ledger: store.loadLedger(seal.id),
    seal,
  });

  type Review = ReturnType<typeof reviewOf>;

  const stage = Effect.fnUntraced(function* stage<
    T extends Revision<unknown>,
    E,
    R,
  >(
    sealId: SealId,
    writer: Writer,
    transition: (review: Review) => Effect.Effect<T, E, R>
  ) {
    const seal = yield* loaded(sealId, writer);
    const admission = yield* admitted(seal, writer);

    if (skipsBody(admission)) {
      return { admission, revision: undefined, seal };
    }

    const revision = yield* transition(
      reviewOf(seal, (r) =>
        runsAndCommits(admission) ? persist(sealId, r) : Effect.void
      )
    );

    return { admission, revision, seal };
  });

  const commit = (
    sealId: SealId,
    staged: Effect.Success<ReturnType<typeof stage>>
  ) =>
    staged.revision && runsAndCommits(staged.admission)
      ? persist(sealId, staged.revision).pipe(
          Effect.map((version) => ({
            seal: staged.revision?.seal ?? staged.seal,
            version,
          }))
        )
      : Effect.succeed({ seal: staged.seal, version: undefined });

  return { admitted, commit, loaded, persist, sealFor, stage };
};
