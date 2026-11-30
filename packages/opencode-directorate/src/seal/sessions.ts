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
import { budget, PhaseSchema } from "../workflow/review/window.ts";
import {
  admit,
  AdmissionFactsSchema,
  isToolCall,
  skips,
  writes,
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
import { SealIdSchema } from "./seal-id.ts";
import type { SealId } from "./seal-id.ts";
import { sessionMarkers } from "./session-markers.ts";
import { sessionRouting } from "./session-routing.ts";

export { takesPart } from "./session-routing.ts";

/** The seal and Liaison session a subagent call was launched for. */
export const LaunchSchema = Schema.Struct({
  parent: SessionIdSchema,
  seal: SealIdSchema,
});

/** What `observe` sees: a committed seal, and its budget phase when it was seen. */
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
    markers.recordedSeal
  );

  const sealFor = Effect.fn("Sessions.sealFor")(function* sealFor(
    sessionID: SessionId,
    sealId: SealId
  ) {
    return yield* routing.attend(sessionID, yield* store.load(sealId));
  });

  // ---------- the door's steps ----------

  /**
   * Whether `writer` may change `seal`: "write" runs the transition and saves what it hands back, "read" runs it on a
   * reported seal and saves nothing, "skip" leaves a reported seal alone without running it. A model step that began
   * before the deadline still sees the tools stripped at lockdown, and the door may have been busy past it: the facts
   * are read at admission.
   */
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

  /**
   * Writes what a revision changed as one uninterruptible commit (the report with its seal, the seal and ledger as a
   * pair, or either alone); the store version it left.
   */
  const persist = (sealId: SealId, revision: Revision<unknown>) =>
    store.commit(sealId, revision);

  /** The seal as the door reads it: a tool caller that participates in it is bound to it on the way. */
  const loaded = (sealId: SealId, writer: Writer) =>
    isToolCall(writer)
      ? sealFor(writer.actor.session, sealId)
      : store.load(sealId);

  /** The review a transition reads: the seal as loaded, its ledger when asked for, and a write-ahead save. */
  const reviewOf = (
    seal: Seal,
    save: (
      revision: Revision<undefined>
    ) => Effect.Effect<unknown, Effect.Error<ReturnType<typeof persist>>>
  ) => ({
    /** Saves `next` now, before an outside effect the transition goes on to cause; the door still saves the result. */
    checkpoint: (next: Seal) =>
      save({ out: undefined, seal: next }).pipe(Effect.asVoid),
    ledger: store.loadLedger(seal.id),
    seal,
  });

  type Review = ReturnType<typeof reviewOf>;

  /**
   * The door up to its commit: loads the seal, applies the guards `writer` is subject to, and runs `transition` on it
   * (its checkpoints are saved as they come). A writer that leaves a reported seal alone is not run (`revision`
   * undefined). `commit` then saves what the transition handed back.
   */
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

    if (skips(admission)) {
      return { admission, revision: undefined, seal };
    }

    const revision = yield* transition(
      reviewOf(seal, (r) =>
        writes(admission) ? persist(sealId, r) : Effect.void
      )
    );

    return { admission, revision, seal };
  });

  /**
   * Saves what a staged transition changed, if its writer may write: the seal as committed, and the store version the
   * commit left (none when nothing was written).
   */
  const commit = (
    sealId: SealId,
    staged: Effect.Success<ReturnType<typeof stage>>
  ) =>
    staged.revision && writes(staged.admission)
      ? persist(sealId, staged.revision).pipe(
          Effect.map((version) => ({
            seal: staged.revision?.seal ?? staged.seal,
            version,
          }))
        )
      : Effect.succeed({ seal: staged.seal, version: undefined });

  return {
    ...markers,
    ...routing,
    admitted,
    commit,
    loaded,
    /**
     * Tells the seal's owner session something without starting a turn. With `id`, the host admits it once: a notice
     * sent again under the same id is the one already queued or shown.
     */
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
    persist,
    sealFor,
    stage,
    store,
  };
});

/** The review a door's transition reads: the seal as loaded, its ledger when asked for, and a write-ahead save. */
export type DoorReview = Parameters<
  Parameters<Effect.Success<typeof sessionsBase>["stage"]>[2]
>[0];

/** What a door's own steps may fail with, besides the transition's own failures. */
export type DoorStepError =
  | Effect.Error<ReturnType<Effect.Success<typeof sessionsBase>["loaded"]>>
  | Effect.Error<ReturnType<Effect.Success<typeof sessionsBase>["admitted"]>>
  | Effect.Error<ReturnType<Effect.Success<typeof sessionsBase>["persist"]>>;

type Base = Effect.Success<typeof sessionsBase>;

type Store = Records["Service"];

type HostSession = Effect.Success<
  ReturnType<Host["Service"]["session"]["get"]>
>;

/** What the door may fail with, besides the transition's own failures: its own steps, and reaching the review's actor. */
type DoorError = DoorStepError | MailroomError;

/**
 * The door: runs `transition` on the review (load, the guards `writer` is subject to, the transition, then the commit of
 * what it handed back) and returns its output. Writers that leave a reported seal alone (Quiet) get nothing back from
 * one.
 */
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

/** What reading a review's ledger or its saved report may fail with, inside a filing. */
type FilingReadError =
  | Effect.Error<ReturnType<Store["loadLedger"]>>
  | Effect.Error<ReturnType<ReportPublication["Service"]["readReport"]>>;

interface ReviewDoorService extends Record<"mutate", Mutate> {
  /**
   * Files the review without its Liaison, as its actor's `filing` state: abandoned for a new review by `abandonedBy`
   * (who must own it), or past its deadline and grace period (checked again there). A reported seal is left alone.
   */
  readonly autoReport: (
    sealId: SealId,
    reason: string,
    abandonedBy?: SessionId
  ) => Effect.Effect<void, DoorError | AbandonRefused | FilingReadError>;
  /**
   * directorate_report, as the review's actor's `filing` state: the protocol gates, the freshness check, and the
   * Directive filed with `prose`; the report's markdown. A gate that holds remembers its gaps and fails with
   * ProtocolHold; a reported seal shows its saved report.
   */
  readonly report: (
    sealId: SealId,
    call: ToolCall,
    prose: typeof ProseSchema.Type
  ) => Effect.Effect<string, DoorError | ProtocolHold | FilingReadError>;
  /**
   * Runs `body` on the committed seal after the guards `call` is subject to, writing nothing and never waiting behind a
   * command.
   */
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
  /**
   * The door, for a write its caller does not own (a hook's, or the tap's): it is queued on the review in its turn and
   * belongs to the activation from then on, so a caller that stops waiting (a hook at its deadline) loses nothing.
   * `then` hears how it ended, in the same ownership: its output, its failure, or why it never ran. `settled`: the
   * write's outcome, for a caller that waits on it.
   */
  readonly post: <T extends Revision<unknown>, E>(
    sealId: SealId,
    writer: Quiet,
    transition: (review: DoorReview) => Effect.Effect<T, E>,
    then: (
      exit: Exit.Exit<T["out"] | undefined, DoorError | E>
    ) => Effect.Effect<void>
  ) => Effect.Effect<{
    readonly afterHandled: Effect.Effect<T["out"] | undefined, DoorError | E>;
    readonly settled: Effect.Effect<T["out"] | undefined, DoorError | E>;
  }>;
}

interface LaunchOriginsService {
  /** Records that the Liaison of `parent` made subagent call `call` for `seal`, open until `takeOrigin(call)`. */
  readonly launch: (
    call: CallId,
    seal: SealId,
    parent: SessionId
  ) => Effect.Effect<void>;
  /** The seals of the subagent calls `parent` made that are still open, reported seals included. */
  readonly launchesBy: (parent: SessionId) => Effect.Effect<Set<SealId>>;
  /**
   * Whether `sealId` still has subagent calls open: a reported review lingers while it does, so a child that appears
   * after the report is stopped rather than adopted.
   */
  readonly lingering: (sealId: SealId) => Effect.Effect<boolean>;
  /**
   * Removes `call`'s origin and returns the seal it was launched for, once: from that review's actor where it runs here,
   * otherwise from the process's hint of the call. None if it was taken or never made. It never brings a review up,
   * claims one, or reads the store, so a hook may ask it.
   */
  readonly takeOrigin: (call: CallId) => Effect.Effect<SealId | undefined>;
}

interface ReviewObservationService {
  /**
   * The committed seal now, then again after every committed change to it and whenever its budget phase moves on (the
   * same seal, the new phase), until a reported seal ends the stream. Interrupting the consumer stops it; a seal that
   * cannot be read fails it.
   */
  readonly observe: (
    sealId: SealId
  ) => Stream.Stream<
    typeof ObservedSchema.Type,
    Effect.Error<ReturnType<Store["open"]>> | MailroomError
  >;
}

interface ReviewReconciliationService {
  /**
   * Marks the review due to settle its runs from the host's record: a write carrying an event or a hook's news to it
   * failed. It never waits behind a command in flight.
   */
  readonly reconcile: (sealId: SealId) => Effect.Effect<void>;
}

interface SessionMarkersService {
  /**
   * Ends every session's work on a reported seal: running children stop, its bindings go, and its owner's Binding is
   * told to remove the owner's marker if it still names the seal. It never waits for that Binding.
   */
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
  notify: (
    seal: Seal,
    text: string,
    id?: SessionMessage.ID
  ) => Effect.Effect<void>;
}

/** What the live review adds to `sessionsBase`: its live views, the launches in flight, and closing a reported seal. */
type LiveSessions = Pick<
  ReviewDoorService,
  "autoReport" | "post" | "read" | "report"
> &
  ReviewObservationService &
  ReviewReconciliationService &
  LaunchOriginsService &
  Pick<SessionMarkersService, "close">;

/** The Sessions port: the session bindings and host records of `sessionsBase`, the door, and the live views of a review. */
export class Sessions extends Context.Service<
  Sessions,
  Pick<
    Base,
    | "active"
    | "agent"
    | "bind"
    | "boundSeals"
    | "boundTo"
    | "directory"
    | "hinted"
    | "info"
    | "interrupt"
    | "notify"
    | "recordedSeal"
    | "sealFor"
  > &
    LiveSessions &
    Record<"mutate", Mutate>
>()("directorate/Sessions") {}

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

/** A tool result; while the seal is open, it ends with the caller's budget line (the Liaison's for unknown callers). */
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

export { withBudgetFooter as done };

/** A new review's first seal and ledger. */
const OpenedSchema = Schema.Struct({ ledger: Ledger, seal: Seal });

/**
 * Opens review `id`: `attempt` captures into the new seal's directory and hands back the first seal and ledger, which
 * are committed together. If it fails or stops before they are, the directory goes (a pair commit already written
 * stays). Its output, the committed seal, and the store version the commit left. It needs no host session.
 */
export const openReview = <A, E, R>(
  id: SealId,
  attempt: Effect.Effect<typeof OpenedSchema.Type & { readonly out: A }, E, R>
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
