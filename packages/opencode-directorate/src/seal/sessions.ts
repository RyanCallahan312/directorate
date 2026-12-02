import type { SessionMessage } from "@opencode/schema/session-message";
import { Context, Effect, Schema } from "effect";
import type { Exit, Stream } from "effect";

import { budgetLine, Liaison } from "../feature/agents/agent.ts";
import type { Actor } from "../feature/agents/agent.ts";
import { Ledger } from "../feature/ledger/entry.ts";
import { ignore } from "../platform/error.ts";
import { SessionIdSchema } from "../platform/host-id.ts";
import type { CallId, SessionId } from "../platform/host-id.ts";
import { Host, SessionHints, ToolCatalog } from "../platform/platform.ts";
import type {
  HookDeadlinePassed,
  MailroomError,
} from "../platform/platform.ts";
import { RecordDiscovery, Records } from "../records/records.ts";
import type { ReportPublication } from "../records/records.ts";
import type { AbandonRefused } from "../workflow/review/custody.ts";
import { PhaseSchema } from "../workflow/review/window.ts";
import { doorSteps } from "./door-steps.ts";
import type {
  ProseSchema,
  ProtocolHold,
  Quiet,
  Revision,
  ToolCall,
  Writer,
} from "./door.ts";
import { Seal } from "./record.ts";
import { SealIdSchema } from "./seal-id.ts";
import type { SealId } from "./seal-id.ts";
import { sessionMarkers } from "./session-markers.ts";
import { sessionRouting } from "./session-routing.ts";

export { takesPart } from "./session-routing.ts";

export const LaunchSchema = Schema.Struct({
  parent: SessionIdSchema,
  seal: SealIdSchema,
});

export const ObservedSchema = Schema.Struct({ phase: PhaseSchema, seal: Seal });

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
    notify: (seal: Seal, text: string, id?: SessionMessage.ID) =>
      seal.ownerSession
        ? host.session
            .synthetic(
              id === undefined
                ? { resume: false, sessionID: seal.ownerSession, text }
                : { id, resume: false, sessionID: seal.ownerSession, text }
            )
            .pipe(ignore(`could not notify the owner of ${seal.id}`, "Warn"))
        : Effect.void,
    store,
  };
});

export type DoorReview = Parameters<
  Parameters<Effect.Success<typeof sessionsBase>["stage"]>[2]
>[0];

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
    writer: Quiet,
    transition: (review: DoorReview) => Effect.Effect<T, E, R>
  ): Effect.Effect<T["out"] | undefined, DoorError | E, R>;
  <T extends Revision<unknown>, E, R>(
    sealId: SealId,
    writer: Writer,
    transition: (review: DoorReview) => Effect.Effect<T, E, R>
  ): Effect.Effect<T["out"], DoorError | E, R>;
}

type FilingReadError =
  | Effect.Error<ReturnType<Store["loadLedger"]>>
  | Effect.Error<ReturnType<ReportPublication["Service"]["readReport"]>>;

interface ReviewDoorService extends Record<"mutate", Mutate> {
  readonly autoReport: (
    sealId: SealId,
    reason: string,
    abandonedBy?: SessionId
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

interface ReviewReconciliationService extends Readonly<
  Record<"isHome", Effect.Effect<(seal: Seal) => boolean>>
> {
  readonly hydrateReview: (
    sealId: SealId
  ) => Effect.Effect<
    void,
    MailroomError | Effect.Error<ReturnType<Store["open"]>>
  >;
  readonly reconcile: (sealId: SealId) => Effect.Effect<void>;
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
  moveBinding: (
    seal: Seal,
    previousOwner: SessionId | undefined
  ) => Effect.Effect<void>;
  notify: (
    seal: Seal,
    text: string,
    id?: SessionMessage.ID
  ) => Effect.Effect<void>;
}

export class ReviewDoor extends Context.Service<
  ReviewDoor,
  ReviewDoorService
>()("directorate/ReviewDoor") {}

export class ReviewObservation extends Context.Service<
  ReviewObservation,
  ReviewObservationService
>()("directorate/ReviewObservation") {}

export class ReviewReconciliation extends Context.Service<
  ReviewReconciliation,
  ReviewReconciliationService
>()("directorate/ReviewReconciliation") {}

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
