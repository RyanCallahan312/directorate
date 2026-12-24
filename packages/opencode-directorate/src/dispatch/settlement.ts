import { DateTime, Match, Schema } from "effect";
import { initialTransition } from "xstate";

import { settlement } from "#dispatch/machine/machine.ts";
import { isRestoredLaunch, stepRun } from "#dispatch/machine/selectors.ts";
import type { SettlementEvent } from "#dispatch/machine/selectors.ts";
import { EndEvidenceCases, endsRun } from "#dispatch/protocol.ts";
import type { EndEvidence } from "#dispatch/protocol.ts";
import { isDispatchRunning, isTerminal } from "#dispatch/run.ts";
import type {
  Dispatch,
  ReturnStatusSchema,
  TerminalStatus,
} from "#dispatch/run.ts";
import type { CallId, MessageId, SessionId } from "#platform/host-id.ts";
import type { HostExecutionEnd } from "#platform/platform.ts";
import type { Seal } from "#seal/record.ts";

const EndMarkerSchema = Schema.Literals(["idle", "execution"]);

type EndMarker = typeof EndMarkerSchema.Type;

const settle = (
  seal: Seal,
  eventFor: (run: Dispatch) => SettlementEvent | undefined
) => {
  const children: Dispatch[] = [];
  let changed = false;

  for (const run of seal.children) {
    const event = eventFor(run);
    const next = event ? stepRun(run, event) : run;

    changed ||= next !== run;

    if (next) {
      children.push(next);
    }
  }

  return changed ? seal.withDispatches(children) : undefined;
};

export const launched = (seal: Seal, launch: Dispatch) => {
  const [restored] = initialTransition(settlement, { run: launch });

  return isRestoredLaunch(restored)
    ? seal.withDispatches([...seal.children, launch])
    : undefined;
};

export const claimed = (
  seal: Seal,
  session: SessionId,
  agent: string,
  title: string | undefined
): Seal | undefined => {
  if (seal.children.some((run) => run.session === session)) {
    return undefined;
  }

  for (const [index, run] of seal.children.entries()) {
    const linked = stepRun(run, { agent, session, title, type: "claim" });

    if (linked && linked !== run) {
      return seal.withDispatches(seal.children.with(index, linked));
    }
  }

  return undefined;
};

export const enqueued = (
  seal: Seal,
  session: SessionId,
  inbox: MessageId,
  text: string
) => settle(seal, () => ({ inbox, session, text, type: "enqueue" }));

export const inboxSettled = (
  seal: Seal,
  session: SessionId,
  inbox: MessageId,
  isDelivered: boolean,
  at: DateTime.Utc
) =>
  settle(seal, () =>
    isDelivered
      ? { inbox, session, type: "deliver" }
      : { at, inbox, session, type: "cancel" }
  );

export const finishedFrom = (
  seal: Seal,
  session: SessionId,
  evidence: EndEvidence
) => {
  const latest = seal.children.findLast((run) =>
    endsRun(run, session, evidence)
  );

  return settle(seal, (run) => ({
    evidence,
    latest: run === latest,
    session,
    type: "end",
  }));
};

export const finished = (
  seal: Seal,
  session: SessionId,
  status: TerminalStatus,
  endedAt: DateTime.Utc,
  marker: EndMarker
) =>
  Match.value(marker).pipe(
    Match.when("execution", () =>
      finishedFrom(
        seal,
        session,
        EndEvidenceCases.Execution.make({ endedAt, status })
      )
    ),
    Match.when("idle", () =>
      finishedFrom(
        seal,
        session,
        EndEvidenceCases.Idle.make({ endedAt, status })
      )
    ),
    Match.exhaustive
  );

export const resumed = (seal: Seal, session: SessionId) => {
  const latest = seal.children.findLast((c) => c.session === session);

  return settle(seal, (run) => ({
    latest: run === latest,
    session,
    type: "resume",
  }));
};

export const returned = (
  seal: Seal,
  call: CallId,
  sessionFromReturnMetadata: SessionId | undefined,
  outcome: typeof ReturnStatusSchema.Type,
  endedAt: DateTime.Utc,
  errored: boolean
) => {
  const next = settle(seal, () => ({
    call,
    endedAt,
    errored,
    outcome,
    session: sessionFromReturnMetadata,
    type: "return",
  }));

  return {
    child: (next ?? seal).children.find((c) => c.call === call)?.session,
    seal: next,
  };
};

/** Running fresh runs alone in their session, by call: a continuation or a reused session settles only from its own events. */
const hostSettleableByCall = (seal: Seal) => {
  const runsIn = Map.groupBy(seal.children, (run) => run.session);

  return new Map(
    seal.children
      .filter(
        (run) =>
          isDispatchRunning(run) &&
          run.session !== undefined &&
          !run.followUp &&
          runsIn.get(run.session)?.length === 1
      )
      .map((run) => [run.call, run] as const)
  );
};

/** Running fresh runs alone in their session, in launch order. */
export const hostSettleable = (seal: Seal) => [
  ...hostSettleableByCall(seal).values(),
];

/** Whether the host's settled execution is this run's own: a child of the review's owner, started since the run. */
export const hostEnds = (seal: Seal, run: Dispatch, end: HostExecutionEnd) =>
  end.parent === seal.ownerSession &&
  DateTime.toEpochMillis(run.startedAt) <=
    DateTime.toEpochMillis(end.startedAt);

const endFromHost = (run: Dispatch, end: HostExecutionEnd) =>
  run.session === undefined
    ? run
    : stepRun(run, {
        evidence: EndEvidenceCases.Execution.make({
          endedAt: end.endedAt,
          status: end.succeeded ? "completed" : "failed",
        }),
        latest: true,
        session: run.session,
        type: "end",
      });

/**
 * The committed `seal` with each host end in `ends` applied to the run whose call it is keyed by, and the runs it
 * settled. Each end is checked again against `seal`: since the host was read, the run may have ended, taken a
 * follow-up, or come to share its session.
 */
export const settledFromHostEnds = (
  seal: Seal,
  ends: ReadonlyMap<CallId, HostExecutionEnd>
) => {
  const settleable = hostSettleableByCall(seal);
  const stepped = new Map<CallId, Dispatch | undefined>();

  for (const [call, end] of ends) {
    const run = settleable.get(call);

    if (run && hostEnds(seal, run, end)) {
      const next = endFromHost(run, end);

      if (next !== run) {
        stepped.set(call, next);
      }
    }
  }

  if (!stepped.size) {
    return { seal: undefined, settled: [] };
  }

  const children = seal.children.flatMap((run) => {
    const next = stepped.has(run.call) ? stepped.get(run.call) : run;

    return next ? [next] : [];
  });

  return {
    seal: seal.withDispatches(children),
    settled: children.filter((run) => stepped.has(run.call) && isTerminal(run)),
  };
};
