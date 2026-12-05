import { Match, Schema } from "effect";
import type { DateTime } from "effect";
import { initialTransition } from "xstate";

import type {
  Dispatch,
  ReturnStatusSchema,
  TerminalStatus,
} from "#dispatch/lifecycle.ts";
import { settlement } from "#dispatch/machine/machine.ts";
import { isRestoredLaunch, stepRun } from "#dispatch/machine/selectors.ts";
import type { SettlementEvent } from "#dispatch/machine/selectors.ts";
import { EndEvidenceCases, endsRun } from "#dispatch/protocol.ts";
import type { EndEvidence } from "#dispatch/protocol.ts";
import type { CallId, MessageId, SessionId } from "#platform/host-id.ts";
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
) => {
  if (seal.children.some((run) => run.session === session)) {
    return;
  }

  for (const [index, run] of seal.children.entries()) {
    const linked = stepRun(run, { agent, session, title, type: "claim" });

    if (linked && linked !== run) {
      return seal.withDispatches(seal.children.with(index, linked));
    }
  }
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
