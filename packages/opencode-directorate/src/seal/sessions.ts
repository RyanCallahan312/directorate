import { Context, Effect, Predicate, Schema } from "effect";
import type { Exit } from "effect";

import { budgetLine, Liaison } from "#agents/agent.ts";
import type { Actor } from "#agents/agent.ts";
import { Ledger } from "#ledger/entry.ts";
import { ignore } from "#platform/error.ts";
import type { SessionId } from "#platform/host-id.ts";
import {
  adaptHostCall,
  Host,
  SessionHints,
  ToolCatalog,
} from "#platform/platform.ts";
import type { HookDeadlinePassed, MailroomError } from "#platform/platform.ts";
import {
  RecordCommit,
  RecordCreation,
  RecordDiscovery,
  Records,
} from "#records/records.ts";
import type { ReportReader } from "#records/records.ts";
import type { AbandonRefused } from "#review/custody.ts";
import { budget } from "#review/window.ts";
import {
  admit,
  AdmissionFactsSchema,
  isToolCall,
  runsAndCommits,
  skipsBody,
} from "#seal/door.ts";
import type {
  ProseSchema,
  ProtocolHold,
  Quiet,
  Revision,
  ToolCall,
  Writer,
} from "#seal/door.ts";
import { Seal } from "#seal/record.ts";
import { sealIdIn } from "#seal/seal-id.ts";
import type { SealId } from "#seal/seal-id.ts";
import { sessionRouting } from "#seal/session-routing.ts";

export { takesPart } from "#seal/session-routing.ts";

const SealEntryKey = Schema.Literal("directorate-seal");

const isSealEntryKey = Schema.is(SealEntryKey);

const sessionMarkers = (host: Host["Service"]) => {
  const entriesOf = (sessionID: SessionId) => {
    const { entry } = host.session.instructions;

    return adaptHostCall("listing seal instructions")(entry.list.bind(entry), {
      sessionID,
    }).pipe(Effect.orElseSucceed(() => []));
  };

  const clearEntry = (sessionID: SessionId) => {
    const { entry } = host.session.instructions;

    return adaptHostCall("removing seal instructions")(
      entry.remove.bind(entry),
      {
        key: SealEntryKey.literal,
        sessionID,
      }
    ).pipe(ignore("could not clear seal instructions"));
  };

  const recordedMarker = Effect.fnUntraced(function* recordedMarker(
    sessionID: SessionId
  ) {
    const entries = yield* entriesOf(sessionID);

    const value = entries.find((e) => isSealEntryKey(e.key))?.value;

    return Predicate.isString(value) ? sealIdIn(value) : undefined;
  });

  const putMarker = (sessionID: SessionId, seal: Seal) => {
    const { entry } = host.session.instructions;

    return adaptHostCall("writing seal instructions")(entry.put.bind(entry), {
      key: SealEntryKey.literal,
      sessionID,
      value: `Active Directorate containment seal ${seal.id} (${seal.mode}): ${seal.description}. Pass this seal id to every directorate_* tool and assignment.`,
    });
  };

  const removeMarkerIf = Effect.fnUntraced(function* removeMarkerIf(
    sessionID: SessionId,
    sealId: SealId
  ) {
    if ((yield* recordedMarker(sessionID)) !== sealId) {
      return;
    }

    yield* clearEntry(sessionID);
  });

  return { putMarker, recordedMarker, removeMarkerIf };
};

type DoorRecords = Pick<Records["Service"], "load" | "loadLedger">;

type Attend = (sessionID: SessionId, seal: Seal) => Effect.Effect<Seal>;

const reviewOf = (
  store: Pick<DoorRecords, "loadLedger">,
  seal: Seal,
  save: (
    revision: Revision<undefined>
  ) => Effect.Effect<
    unknown,
    Effect.Error<ReturnType<RecordCommit["Service"]["commit"]>>
  >
) => ({
  checkpoint: (next: Seal) =>
    save({ out: undefined, seal: next }).pipe(Effect.asVoid),
  ledger: store.loadLedger(seal.id),
  seal,
});

export type DoorReview = ReturnType<typeof reviewOf>;

const doorSteps = (
  store: DoorRecords,
  revisions: RecordCommit["Service"],
  catalog: Pick<ToolCatalog["Service"], "keeps">,
  attend: Attend
) => {
  const sealFor = Effect.fn("ReviewDoor.sealFor")(function* sealFor(
    sessionID: SessionId,
    sealId: SealId
  ) {
    return yield* attend(sessionID, yield* store.load(sealId));
  });

  const loaded = (sealId: SealId, writer: Writer) =>
    isToolCall(writer)
      ? sealFor(writer.actor.session, sealId)
      : store.load(sealId);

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
    revisions.commit(sealId, revision);

  const stage = Effect.fnUntraced(function* stage<
    T extends Revision<unknown>,
    E,
    R,
  >(
    sealId: SealId,
    writer: Writer,
    transition: (review: DoorReview) => Effect.Effect<T, E, R>
  ) {
    const seal = yield* loaded(sealId, writer);
    const admission = yield* admitted(seal, writer);

    if (skipsBody(admission)) {
      return { admission, revision: undefined, seal };
    }

    const revision = yield* transition(
      reviewOf(store, seal, (r) =>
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

export const sessionsBase = Effect.gen(function* sessionsBase() {
  const host = yield* Host;
  const store = yield* Records;
  const revisions = yield* RecordCommit;
  const catalog = yield* ToolCatalog;
  const hints = yield* SessionHints;
  const discovery = yield* RecordDiscovery;
  const markers = sessionMarkers(host);

  const routing = sessionRouting(
    host,
    hints,
    { find: store.find, list: discovery.list },
    markers.recordedMarker
  );

  return {
    ...markers,
    ...routing,
    ...doorSteps(store, revisions, catalog, routing.attend),
    store,
  };
});

export type DoorStepError =
  | Effect.Error<ReturnType<Effect.Success<typeof sessionsBase>["loaded"]>>
  | Effect.Error<ReturnType<Effect.Success<typeof sessionsBase>["admitted"]>>
  | Effect.Error<ReturnType<Effect.Success<typeof sessionsBase>["persist"]>>
  | Effect.Error<ReturnType<Store["open"]>>;

type Base = Effect.Success<typeof sessionsBase>;

type Store = Records["Service"];

type HostSession = Effect.Success<
  ReturnType<Host["Service"]["session"]["get"]>
>;

type DoorError = DoorStepError | MailroomError;

interface Mutate {
  <T extends Revision<unknown>, E, R>(
    sealId: SealId,
    writer: ToolCall,
    transition: (review: DoorReview) => Effect.Effect<T, E, R>
  ): Effect.Effect<T["out"], DoorError | E, R>;
  <T extends Revision<unknown>, E, R>(
    sealId: SealId,
    writer: Writer,
    transition: (review: DoorReview) => Effect.Effect<T, E, R>
  ): Effect.Effect<T["out"] | undefined, DoorError | E, R>;
}

type FilingReadError =
  | Effect.Error<ReturnType<Store["loadLedger"]>>
  | Effect.Error<ReturnType<ReportReader["Service"]["readReport"]>>;

interface ReviewDoorService extends Record<"mutate", Mutate> {
  readonly abandon: (
    sealId: SealId,
    abandonedBy: SessionId
  ) => Effect.Effect<void, DoorError | AbandonRefused | FilingReadError>;
  readonly report: (
    sealId: SealId,
    call: ToolCall,
    prose: typeof ProseSchema.Type
  ) => Effect.Effect<string, DoorError | ProtocolHold | FilingReadError>;
  readonly read: <A, E, R>(
    sealId: SealId,
    call: ToolCall,
    body: (seal: Seal) => Effect.Effect<A, E, R>
  ) => Effect.Effect<
    A,
    | E
    | Effect.Error<ReturnType<Store["load"]>>
    | Effect.Error<ReturnType<Base["admitted"]>>,
    R
  >;
  sealFor: (
    sessionID: SessionId,
    sealId: SealId
  ) => Effect.Effect<Seal, Effect.Error<ReturnType<Store["load"]>>>;
  readonly post: <T extends Revision<unknown>, E>(
    sealId: SealId,
    writer: Quiet,
    transition: (review: DoorReview) => Effect.Effect<T, E>,
    then: (
      exit: Exit.Exit<T["out"] | undefined, DoorError | E>
    ) => Effect.Effect<void>
  ) => Effect.Effect<{
    readonly afterHandled: Effect.Effect<T["out"] | undefined, DoorError | E>;
  }>;
}

interface SessionRoutingService extends Record<
  "hintedSeals",
  Effect.Effect<ReadonlySet<SealId>>
> {
  active: (
    sessionID: SessionId
  ) => Effect.Effect<
    Seal | undefined,
    | Effect.Error<ReturnType<Store["find"]>>
    | Effect.Error<ReturnType<RecordDiscovery["Service"]["list"]>>
  >;
  agent: (
    sessionID: SessionId
  ) => Effect.Effect<HostSession["agent"] | undefined>;
  directory: (
    sessionID: SessionId
  ) => Effect.Effect<HostSession["location"]["directory"] | undefined>;
  hinted: (
    sessionID: SessionId
  ) => Effect.Effect<
    Seal | undefined,
    HookDeadlinePassed | Effect.Error<ReturnType<Store["find"]>>
  >;
  hintSession: (sessionID: SessionId, sealId: SealId) => Effect.Effect<void>;
  hintedSeal: (sessionID: SessionId) => Effect.Effect<SealId | undefined>;
  info: (sessionID: SessionId) => Effect.Effect<HostSession | undefined>;
  interrupt: (sessionID: SessionId) => Effect.Effect<void>;
}

export class ReviewDoor extends Context.Service<
  ReviewDoor,
  ReviewDoorService
>()("directorate/ReviewDoor") {}

export class SessionRouting extends Context.Service<
  SessionRouting,
  SessionRoutingService
>()("directorate/SessionRouting") {}

export class HookSessionRouting extends Context.Service<
  HookSessionRouting,
  Pick<
    SessionRoutingService,
    "directory" | "hinted" | "hintedSeal" | "hintSession" | "interrupt"
  >
>()("directorate/HookSessionRouting") {}

export const withBudgetFooter = Effect.fnUntraced(function* withBudgetFooter(
  seal: Seal,
  text: string,
  by?: Actor
) {
  return {
    content: seal.reportedAt
      ? text
      : `${text}\n\n${yield* budgetLine(by?.role ?? Liaison, seal.window)}`,
  };
});

const OpenedSchema = Schema.Struct({ ledger: Ledger, seal: Seal });

export type Opened<A> = typeof OpenedSchema.Type & { readonly out: A };

export const openReview = Effect.fnUntraced(function* openReview<A, E, R>(
  id: SealId,
  attempt: Effect.Effect<Opened<A>, E, R>
) {
  const { create } = yield* RecordCreation;
  const { commit } = yield* RecordCommit;

  return yield* create(
    id,
    attempt.pipe(
      Effect.flatMap(({ ledger, out, seal }) =>
        commit(id, { ledger, out: undefined, seal }).pipe(
          Effect.map((version) => ({ out, seal, version }))
        )
      )
    )
  );
});
