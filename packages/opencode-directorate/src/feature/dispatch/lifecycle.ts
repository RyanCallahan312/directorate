// Dispatches: the Directorate Auditor, Seat, and Compliance runs a review sends out, stored in seal.json's children, as a
// region of the review's state chart: launching → running → completed | failed, and a completed run that works again is
// running again. Each transition returns the new seal, or undefined if nothing changed, so callers write only changes.
import { DateTime, Schema } from "effect";

import {
  CallIdSchema,
  MessageIdSchema,
  SessionIdSchema,
} from "../../platform/host-id.ts";
import type { CallId, MessageId, SessionId } from "../../platform/host-id.ts";
import { Time } from "../../platform/stored.ts";
import type { Seal } from "../../seal/record.ts";
import {
  Auditor,
  Compliance,
  DispatchableIdSchema,
  Seat as SeatAgent,
} from "../agents/agent.ts";
import type { Actor } from "../agents/agent.ts";
import { entryIdsIn, isAnswered } from "../ledger/entry.ts";
import type { Ledger } from "../ledger/entry.ts";

const opt = Schema.optional;

/** A follow-up's prompt as it moves through the child session's inbox: queued as `inbox`, then delivered. */
const FollowUpSchema = Schema.Struct({
  delivered: opt(Schema.Boolean),
  inbox: opt(MessageIdSchema),
});

/** A dispatch's state, as seal.json names it. */
const DispatchStatusSchema = Schema.Literals([
  "launching",
  "running",
  "completed",
  "failed",
]);

const TerminalStatusSchema = DispatchStatusSchema.pick(["completed", "failed"]);

export type TerminalStatus = typeof TerminalStatusSchema.Type;

type ReturnStatus = Exclude<typeof DispatchStatusSchema.Type, "launching">;

/**
 * One run the Liaison sends out in this review, stored in seal.json's children. Every status round-trips the same fields:
 * a run that never linked its session can still complete, and a follow-up keeps its inbox record.
 */
export class Dispatch extends Schema.Class<
  Dispatch,
  { readonly brand: unique symbol }
>("directorate/Dispatch")({
  /** The agent it runs: an Auditor, Seat, or Compliance. */
  agent: DispatchableIdSchema,
  call: CallIdSchema,
  /** The human-readable part of the OpenCode child session's title. */
  description: opt(Schema.String),
  /** When it ended: every transition to completed or failed sets it, and none to launching or running keeps it. */
  endedAt: opt(Time),
  /** A follow-up to an existing child session: a new run of it, or joined to its running one. */
  followUp: opt(FollowUpSchema),
  /** The model the launch named, which for a Directorate Seat is its seat. */
  model: opt(Schema.String),
  prompt: Schema.String,
  session: opt(SessionIdSchema),
  startedAt: Time,
  status: DispatchStatusSchema,
}) {}

const isLaunchingStatus = Schema.is(DispatchStatusSchema.pick(["launching"]));
const isRunningStatus = Schema.is(DispatchStatusSchema.pick(["running"]));
const isCompletedStatus = Schema.is(DispatchStatusSchema.pick(["completed"]));
const isFailedStatus = Schema.is(DispatchStatusSchema.pick(["failed"]));

const isOutstandingStatus = Schema.is(
  DispatchStatusSchema.pick(["launching", "running"])
);

const isTerminalStatus = Schema.is(TerminalStatusSchema);

export const isOutstanding = (c: Dispatch) => isOutstandingStatus(c.status);
export const isLaunching = (c: Dispatch) => isLaunchingStatus(c.status);
const isCompleted = (c: Dispatch) => isCompletedStatus(c.status);
export const isFailed = (c: Dispatch) => isFailedStatus(c.status);

/** How a run ended: its final state, as seal.json names it, and when. */
const RunEndSchema = Schema.Struct({
  endedAt: Schema.DateTimeUtc,
  status: TerminalStatusSchema,
});

type RunEnd = typeof RunEndSchema.Type;

/**
 * What says a session's execution ended: a session.idle event; an execution event, which also settles delivered
 * follow-ups and may fail a completed run; or the host's own record, read after a reload, which settles only the
 * outstanding runs that were no follow-up.
 */
const EndMarkerSchema = Schema.Literals(["idle", "execution", "record"]);

export type EndMarker = typeof EndMarkerSchema.Type;

/** An end that settles follow-ups already delivered. */
const settlesDelivered = Schema.is(
  EndMarkerSchema.pick(["execution", "record"])
);

/** An end read from the host's record after a reload. */
const isRecordEnd = Schema.is(EndMarkerSchema.pick(["record"]));

export const outstandingDispatches = (seal: Seal) =>
  seal.children.filter(isOutstanding);

/** One per child session (its latest run), since a follow-up joined to a running child shares its session. */
export const perSession = (runs: readonly Dispatch[]) => [
  ...new Map(runs.map((x) => [x.session ?? x.call, x])).values(),
];

export const dispatchQuestion = (c: Pick<Dispatch, "prompt">) =>
  c.prompt
    .split("\n")
    .find((l) => /^(?:question|entries):/iu.test(l.trim()))
    ?.trim()
    .replace(/^(?:question|entries):\s*/iu, "") ?? c.prompt.slice(0, 160);

/** A panel seat as readers see it: the model without its provider. */
export const seatName = (model: string) => model.slice(model.indexOf("/") + 1);

/** A dispatch as readers see it: a Seat by its model, anyone else by role. */
export const dispatchName = (c: Pick<Dispatch, "agent" | "model">) =>
  SeatAgent.is(c.agent) && c.model ? seatName(c.model) : c.agent;

/** Whoever raised or decided something, named as `dispatchName` names them. */
export const actorName = (seal: Seal, a: Actor) => {
  const c = seal.children.find((x) => x.session === a.session);

  return c ? dispatchName(c) : a.agent;
};

/** A panel seat's status as the report shows it: a dispatch's, partial, or not launched. */
const SeatStatusSchema = Schema.Literals([
  ...DispatchStatusSchema.literals,
  "partial",
  "not launched",
]);

type SeatStatus = typeof SeatStatusSchema.Type;

/** A seat whose completed run did not read every region. */
export const isPartialSeat = Schema.is(SeatStatusSchema.pick(["partial"]));

/** A seat one of whose finished runs read every region. */
export const isCompletedSeat = Schema.is(SeatStatusSchema.pick(["completed"]));

/** A seat's status as the report shows it: completed, partial (a run completed but did not read everything), or its latest run's. */
const seatStatus = (
  done: boolean,
  partial: boolean,
  latest: Dispatch | undefined
): SeatStatus => {
  if (done) {
    return "completed";
  }

  if (partial) {
    return "partial";
  }

  return latest?.status ?? "not launched";
};

/**
 * A seat completes only if one of its finished sessions read the entire current generation. It is missing (the next
 * launch may take it) unless it completed or its latest run is still going.
 */
export const panelSeats = (seal: Seal) =>
  (seal.panel ?? []).map((model) => {
    const runs = seal.children.filter(
      (c) => SeatAgent.is(c.agent) && c.model === model
    );

    const completed = runs.filter(isCompleted);

    const unread = Math.min(
      seal.regions.length,
      ...completed.map(
        (c) =>
          seal.regions.filter(
            (r) => !c.session || !r.readBy.includes(c.session)
          ).length
      )
    );

    const latest = runs.at(-1);
    const going = latest !== undefined && isOutstanding(latest);
    const done = completed.length > 0 && unread === 0;

    const status = seatStatus(done, completed.length > 0 && !going, latest);

    return {
      missing: !done && !going,
      model,
      runs,
      sessions: new Set(runs.flatMap((c) => (c.session ? [c.session] : []))),
      status,
      unread,
    };
  });

/**
 * The next seat a Directorate Seat launch takes: the first with no run that is launching, running, or completed. With
 * no regions there is nothing to review, so no seat is missing.
 */
export const missingSeats = (seal: Seal) =>
  seal.regions.length ? panelSeats(seal).filter((s) => s.missing) : [];

export const openSeat = (seal: Seal) => missingSeats(seal)[0]?.model;

const dispatchKey = (c: Dispatch) =>
  `${c.agent}\0${c.model ?? ""}\0${dispatchQuestion(c)}`;

/** A Compliance run is answered once every entry on its entries line is decided, whichever run decided it. */
const decided = (c: Dispatch, ledger: Ledger) => {
  if (!Compliance.is(c.agent) || !/^entries:/imu.test(c.prompt)) {
    return false;
  }

  const ids = entryIdsIn(dispatchQuestion(c));

  return (
    ids.length > 0 &&
    ids.every((id) => ledger.entries.some((e) => e.id === id && !e.isOpen))
  );
};

/** An Auditor question as an `answered` note names it: the `question:` line, with or without its label. */
export const questionText = (text: string) =>
  text.trim().replace(/^question:\s*/iu, "");

/** An Auditor run whose question the Liaison recorded as answered itself. */
const answered = (c: Dispatch, ledger: Ledger) =>
  Auditor.is(c.agent) &&
  ledger.notes.some(
    (n) => isAnswered(n.kind) && questionText(n.text) === dispatchQuestion(c)
  );

/**
 * Failed dispatches whose question no later run of the same agent (and model) completed or the Liaison answered, or
 * whose entries stay open.
 */
export const failedDispatches = (seal: Seal, ledger: Ledger) => {
  const done = new Set<string>();

  return seal.children
    .toReversed()
    .filter((c) => {
      if (isCompleted(c)) {
        done.add(dispatchKey(c));
      }

      return (
        isFailed(c) &&
        !done.has(dispatchKey(c)) &&
        !decided(c, ledger) &&
        !answered(c, ledger)
      );
    })
    .toReversed();
};

/** The questions the Auditor runs among `runs` asked. */
const auditorQuestions = (runs: readonly Dispatch[]) =>
  runs.flatMap((c) => (Auditor.is(c.agent) ? [dispatchQuestion(c)] : []));

/** The questions of failed Auditor runs no later run completed and the Liaison has not answered. */
export const failedAuditorQuestions = (seal: Seal, ledger: Ledger) =>
  auditorQuestions(failedDispatches(seal, ledger));

/** Auditor questions a review left unanswered: still running when it closed, or failed and never answered. */
export const unansweredQuestions = (seal: Seal, ledger: Ledger) => [
  ...new Set([
    ...auditorQuestions(outstandingDispatches(seal)),
    ...failedAuditorQuestions(seal, ledger),
  ]),
];

export const update = (seal: Seal, step: (c: Dispatch) => Dispatch) => {
  const children = seal.children.map(step);

  return children.some((c, i) => c !== seal.children[i])
    ? seal.withDispatches(children)
    : undefined;
};

/** The Liaison launched an Auditor, Seat, or Compliance run. */
export const launched = (seal: Seal, launch: Dispatch) =>
  isLaunching(launch)
    ? seal.withDispatches([...seal.children, launch])
    : undefined;

/** A launch the subagent tool rejected before it ran: there is no child, and no failure to report. */
export const withdrawn = (seal: Seal, launch: Dispatch) =>
  seal.withDispatches(seal.children.filter((c) => c !== launch));

export const launchTitle = (
  launch: Pick<Dispatch, "description" | "agent" | "call">
) => `${launch.description ?? launch.agent} · ${launch.call}`;

/** Claim only the launch whose correlation suffix was sent to OpenCode. */
export const claimed = (
  seal: Seal,
  session: SessionId,
  agent: string,
  title: string | undefined
) => {
  if (seal.children.some((c) => c.session === session)) {
    return;
  }

  const claim = seal.children.find(
    (c) =>
      !c.session &&
      c.agent === agent &&
      isLaunching(c) &&
      launchTitle(c) === title
  );

  return (
    claim &&
    update(seal, (c) =>
      c === claim ? new Dispatch({ ...c, session, status: "running" }) : c
    )
  );
};

/** A session's latest run; follow-ups can register before older events are consumed. */
const latest = (seal: Seal, session: SessionId) =>
  seal.children.findLast((c) => c.session === session);

const FOLLOW_UP_MARKER = "\n\n[Directorate follow-up: ";

/** OpenCode's subagent tool forwards the prompt text, but not the parent tool call ID. */
export const followUpPrompt = (c: Pick<Dispatch, "call" | "prompt">) =>
  `${c.prompt}${FOLLOW_UP_MARKER}${c.call}]`;

/** A cheap prefilter: only text carrying the follow-up marker can match a run in `enqueued`. */
export const mayBeFollowUp = (text: string) => text.includes(FOLLOW_UP_MARKER);

export const enqueued = (
  seal: Seal,
  session: SessionId,
  inbox: MessageId,
  text: string
) =>
  update(seal, (c) =>
    c.session === session &&
    c.followUp &&
    !c.followUp.inbox &&
    followUpPrompt(c) === text
      ? new Dispatch({ ...c, followUp: { inbox } })
      : c
  );

export const inboxSettled = (
  seal: Seal,
  session: SessionId,
  inbox: MessageId,
  delivered: boolean,
  at: DateTime.Utc
) =>
  update(seal, (c) => {
    if (
      c.session !== session ||
      c.followUp?.inbox !== inbox ||
      c.followUp.delivered ||
      !isOutstanding(c)
    ) {
      return c;
    }

    return delivered
      ? new Dispatch({
          ...c,
          followUp: { delivered: true, inbox },
          status: "running",
        })
      : new Dispatch({ ...c, endedAt: at, status: "failed" });
  });

/**
 * A promoted follow-up delivered as `inbox`: still running, or ended as `ended` says, with the first terminal marker
 * after it.
 */
export const followUpRecovered = (
  c: Dispatch,
  inbox: MessageId,
  ended?: RunEnd
) =>
  new Dispatch({
    ...c,
    followUp: { delivered: true, inbox },
    status: "running",
    ...ended,
  });

/** An execution can drain several delivered prompts, but never settles one still in the inbox. */
export const finished = (
  seal: Seal,
  session: SessionId,
  ending: TerminalStatus,
  endedAt: DateTime.Utc,
  marker: EndMarker
) => {
  const runs = seal.children.filter(
    (c) =>
      c.session === session &&
      (c.followUp
        ? settlesDelivered(marker) && c.followUp.delivered
        : DateTime.toEpochMillis(c.startedAt) <=
          DateTime.toEpochMillis(endedAt))
  );

  const latestRun = runs.at(-1);

  return update(seal, (c) =>
    runs.includes(c) &&
    (!isRecordEnd(marker) || !c.followUp) &&
    (isOutstanding(c) ||
      (!isRecordEnd(marker) &&
        isFailedStatus(ending) &&
        c === latestRun &&
        !c.followUp &&
        isCompleted(c)))
      ? new Dispatch({ ...c, endedAt, status: ending })
      : c
  );
};

/** A completed run doing more work without a new launch is running again. */
export const resumed = (seal: Seal, session: SessionId) => {
  const run = latest(seal, session);

  return update(seal, (c) =>
    c === run && isCompleted(c)
      ? new Dispatch({ ...c, endedAt: undefined, status: "running" })
      : c
  );
};

/**
 * The subagent tool returned for launch `call`, naming the child's session and how it ended. Failure wins; an outcome
 * the session events already recorded is never undone by a background "running".
 */
export const returned = (
  seal: Seal,
  call: CallId,
  session: SessionId | undefined,
  outcome: ReturnStatus,
  endedAt: DateTime.Utc
) =>
  update(seal, (c) => {
    if (c.call !== call) {
      return c;
    }

    const linked = session ?? c.session;
    const sameSession = linked === c.session;
    const settled = sameSession && isTerminalStatus(c.status);
    const status = isFailedStatus(outcome) || !settled ? outcome : c.status;

    if (sameSession && c.status === status) {
      return c;
    }

    return new Dispatch({
      ...c,
      endedAt: isRunningStatus(status)
        ? undefined
        : ((sameSession ? c.endedAt : undefined) ?? endedAt),
      session: linked,
      status,
    });
  });
