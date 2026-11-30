import type { SessionMessage } from "@opencode/schema/session-message";
import { Match, Schema } from "effect";
import type { DateTime } from "effect";
import { initialTransition, transition } from "xstate";
import type { EventFromLogic } from "xstate";

import type { CallId, MessageId, SessionId } from "../../platform/host-id.ts";
import type { Seal } from "../../seal/record.ts";
import { endsRun, promotedInput } from "./decision.ts";
import type {
  Dispatch,
  ReturnStatusSchema,
  TerminalStatus,
} from "./lifecycle.ts";
import { settlement } from "./machine/machine.ts";
import { isRestoredLaunch, settlementRun } from "./machine/selectors.ts";
import { EndEvidenceCases } from "./protocol.ts";
import type { EndEvidence, Reread } from "./protocol.ts";

export { sighted } from "./decision.ts";

export type { Reread } from "./protocol.ts";

const EndMarkerSchema = Schema.Literals(["idle", "execution", "record"]);

export type EndMarker = typeof EndMarkerSchema.Type;

type SettlementEvent = EventFromLogic<typeof settlement>;

const step = (run: Dispatch, event: SettlementEvent) => {
  const [restored] = initialTransition(settlement, { run });
  const [next] = transition(settlement, restored, event);

  return settlementRun(next);
};

const settle = (
  seal: Seal,
  eventFor: (
    run: Dispatch,
    children: readonly Dispatch[]
  ) => SettlementEvent | undefined
) => {
  const children: Dispatch[] = [];
  let changed = false;

  for (const run of seal.children) {
    const event = eventFor(run, children);
    const next = event ? step(run, event) : run;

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
  const held = seal.children.some((c) => c.session === session);

  return settle(seal, (_run, settled) => ({
    agent,
    linked: held || settled.some((c) => c.session === session),
    session,
    title,
    type: "claim",
  }));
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
  marker: EndMarker,
  seen?: Reread
) =>
  Match.value(marker).pipe(
    Match.when("execution", () =>
      finishedFrom(
        seal,
        session,
        EndEvidenceCases.Execution.make({ endedAt, seen, status })
      )
    ),
    Match.when("idle", () =>
      finishedFrom(
        seal,
        session,
        EndEvidenceCases.Idle.make({ endedAt, seen, status })
      )
    ),
    Match.when("record", () =>
      finishedFrom(
        seal,
        session,
        seen
          ? EndEvidenceCases.Record.make({ endedAt, seen, status })
          : EndEvidenceCases.LegacyRecord.make({ endedAt, status })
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
  session: SessionId | undefined,
  outcome: typeof ReturnStatusSchema.Type,
  endedAt: DateTime.Utc,
  errored: boolean
) => {
  const next = settle(seal, () => ({
    call,
    endedAt,
    errored,
    outcome,
    session,
    type: "return",
  }));

  return {
    child: (next ?? seal).children.find((c) => c.call === call)?.session,
    seal: next,
  };
};

export const reconciled = (
  seal: Seal,
  session: SessionId,
  messages: readonly SessionMessage.Info[],
  status: TerminalStatus,
  endedAt: DateTime.Utc,
  seen: Reread
) => {
  const followed = settle(seal, (run) => {
    const promoted = run.followUp && promotedInput(run, messages);

    return promoted && { ...promoted, seen, session, type: "recover" };
  });

  return (
    finishedFrom(
      followed ?? seal,
      session,
      EndEvidenceCases.Record.make({ endedAt, seen, status })
    ) ?? followed
  );
};
