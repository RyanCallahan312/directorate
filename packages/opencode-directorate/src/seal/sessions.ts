import { Context, Effect, Predicate, Schema } from "effect";
import type { Exit, Stream } from "effect";

import { budgetLine, Liaison } from "../feature/agents/agent.ts";
import type { Actor } from "../feature/agents/agent.ts";
import { Ledger } from "../feature/ledger/entry.ts";
import { ignore } from "../platform/error.ts";
import type { CallId, SessionId } from "../platform/host-id.ts";
import { Host, SessionHints, ToolCatalog } from "../platform/platform.ts";
import type {
  HookDeadlinePassed,
  MailroomError,
} from "../platform/platform.ts";
import { RecordDiscovery, Records } from "../records/records.ts";
import type { ReportPublication } from "../records/records.ts";
import type { AbandonRefused } from "../workflow/review/custody.ts";
import { budget, PhaseSchema } from "../workflow/review/window.ts";
import {
  admit,
  AdmissionFactsSchema,
  isToolCall,
  runsAndCommits,
  skipsBody,
} from "./door.ts";
import type {
  ProseSchema,
  ProtocolHold,
  Quiet,
  Revision,
  ToolCall,
  Writer,
} from "./door.ts";
import { Seal } from "./record.ts";
import { sealIdIn } from "./seal-id.ts";
import type { SealId } from "./seal-id.ts";
import { sessionRouting } from "./session-routing.ts";

export { takesPart } from "./session-routing.ts";

export const ObservedSchema = Schema.Struct({ phase: PhaseSchema, seal: Seal });

const SealEntryKey = Schema.Literal("directorate-seal");

const isSealEntryKey = Schema.is(SealEntryKey);

const sessionMarkers = (host: Host["Service"]) => {
  const recordedMarker = Effect.fnUntraced(function* recordedMarker(
    sessionID: SessionId
  ) {
    const entries = yield* host.session.instructions.entry
      .list({ sessionID })
      .pipe(Effect.orElseSucceed(() => []));

    const value = entries.find((e) => isSealEntryKey(e.key))?.value;

    return Predicate.isString(value) ? sealIdIn(value) : undefined;
  });

  const putMarker = (sessionID: SessionId, seal: Seal) =>
    host.session.instructions.entry.put({
      key: SealEntryKey.literal,
      sessionID,
      value: `Active Directorate containment seal ${seal.id} (${seal.mode}): ${seal.description}. Pass this seal id to every directorate_* tool and assignment.`,
    });

  const removeMarkerIf = Effect.fnUntraced(function* removeMarkerIf(
    sessionID: SessionId,
    sealId: SealId
  ) {
    if ((yield* recordedMarker(sessionID)) !== sealId) {
      return;
    }

    yield* host.session.instructions.entry
      .remove({ key: SealEntryKey.literal, sessionID })
      .pipe(ignore("could not clear seal instructions"));
  });

  return { putMarker, recordedMarker, removeMarkerIf };
};

type DoorRecords = Pick<Records["Service"], "commit" | "load" | "loadLedger">;

type Attend = (sessionID: SessionId, seal: Seal) => Effect.Effect<Seal>;

const reviewOf = (
  store: Pick<DoorRecords, "loadLedger">,
  seal: Seal,
  save: (
    revision: Revision<undefined>
  ) => Effect.Effect<unknown, Effect.Error<ReturnType<DoorRecords["commit"]>>>
) => ({
  checkpoint: (next: Seal) =>
    save({ out: undefined, seal: next }).pipe(Effect.asVoid),
  ledger: store.loadLedger(seal.id),
  seal,
});

export type DoorReview = ReturnType<typeof reviewOf>;

const doorSteps = (
  store: DoorRecords,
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
    store.commit(sealId, revision);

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
    ...doorSteps(store, catalog, routing.attend),
    store,
  };
});

export type DoorStepError =
  | Effect.Error<ReturnType<Effect.Success<typeof sessionsBase>["loaded"]>>
  | Effect.Error<ReturnType<Effect.Success<typeof sessionsBase>["admitted"]>>
  | Effect.Error<ReturnType<Effect.Success<typeof sessionsBase>["persist"]>>;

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
  | Effect.Error<ReturnType<ReportPublication["Service"]["readReport"]>>;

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

interface LaunchOriginsService {
  readonly launch: (
    call: CallId,
    seal: SealId,
    parent: SessionId
  ) => Effect.Effect<void>;
  readonly launchesBy: (parent: SessionId) => Effect.Effect<Set<SealId>>;
  readonly lingering: (sealId: SealId) => Effect.Effect<boolean>;
  readonly takeOrigin: (call: CallId) => Effect.Effect<SealId | undefined>;
}

interface ReviewObservationService {
  readonly states: (sealId: SealId) => Stream.Stream<string[]>;
  readonly observe: (
    sealId: SealId
  ) => Stream.Stream<
    typeof ObservedSchema.Type,
    Effect.Error<ReturnType<Store["open"]>> | MailroomError
  >;
}

interface SessionMarkersService {
  readonly clearWith: (
    clear: (session: SessionId, sealId: SealId) => Effect.Effect<void>
  ) => Effect.Effect<void>;
  readonly close: (seal: Seal) => Effect.Effect<void>;
  putMarker: (
    sessionID: SessionId,
    seal: Seal
  ) => ReturnType<Host["Service"]["session"]["instructions"]["entry"]["put"]>;
  recordedMarker: (sessionID: SessionId) => Effect.Effect<SealId | undefined>;
  removeMarkerIf: (sessionID: SessionId, sealId: SealId) => Effect.Effect<void>;
}

interface SessionRoutingService extends Record<
  "hintedSeals",
  Effect.Effect<Set<SealId>>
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

export class ReviewObservation extends Context.Service<
  ReviewObservation,
  ReviewObservationService
>()("directorate/ReviewObservation") {}

export class LaunchOrigins extends Context.Service<
  LaunchOrigins,
  LaunchOriginsService
>()("directorate/LaunchOrigins") {}

export class SessionRouting extends Context.Service<
  SessionRouting,
  SessionRoutingService
>()("directorate/SessionRouting") {}

export class SessionMarkers extends Context.Service<
  SessionMarkers,
  SessionMarkersService
>()("directorate/SessionMarkers") {}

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

export const openReview = <A, E, R>(
  id: SealId,
  attempt: Effect.Effect<Opened<A>, E, R>
) =>
  Effect.flatMap(Effect.service(Records), (store) =>
    store.create(
      id,
      attempt.pipe(
        Effect.flatMap(({ ledger, out, seal }) =>
          store
            .commit(id, { ledger, out: undefined, seal })
            .pipe(Effect.map((version) => ({ out, seal, version })))
        )
      )
    )
  );
