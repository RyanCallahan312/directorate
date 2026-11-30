// Settlement: the one machine that decides how a run moves when the Liaison launches it, its child is claimed, its
// follow-up is queued, delivered, or cancelled, its execution ends, it resumes, the subagent tool returns, or a reload
// reads the host's record. Each step is pure: it restores a machine from the stored run and computes the next one, so
// every callback decides from the record it just read under `Sessions.mutate`, and a failed write leaves nothing behind.
import type { SessionMessage } from "@opencode/schema/session-message";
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
import type { EndMarker, Reread } from "./protocol.ts";

export { sighted } from "./decision.ts";

export type { EndMarker, Reread } from "./protocol.ts";

type SettlementEvent = EventFromLogic<typeof settlement>;

/** One run after `event`: unchanged, rebuilt, or withdrawn (undefined). */
const step = (run: Dispatch, event: SettlementEvent) => {
  const [restored] = initialTransition(settlement, { run });
  const [next] = transition(settlement, restored, event);

  return settlementRun(next);
};

/**
 * Every run of `seal` after the event `eventFor` addresses to it (none for undefined), in order; the seal unchanged
 * (undefined) if no run changed.
 */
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

/** The Liaison launched an Auditor, Seat, or Compliance run: only a launching run joins the seal. */
export const launched = (seal: Seal, launch: Dispatch) => {
  const [restored] = initialTransition(settlement, { run: launch });

  return isRestoredLaunch(restored)
    ? seal.withDispatches([...seal.children, launch])
    : undefined;
};

/** OpenCode created child `session`: link it to the first launch it answers, unless the seal already holds it. */
export const claimed = (
  seal: Seal,
  session: SessionId,
  agent: string,
  title: string | undefined
) => {
  const held = seal.children.some((c) => c.session === session);

  // Once a run takes the session, no later run can.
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

/** The child's inbox delivered or cancelled follow-up `inbox`. */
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

/**
 * Session `session`'s execution ended as `ending` at `endedAt`, as `marker` reports it; `seen`: the recovery read it
 * came from, unless a live event reported it.
 */
export const finished = (
  seal: Seal,
  session: SessionId,
  ending: TerminalStatus,
  endedAt: DateTime.Utc,
  marker: EndMarker,
  seen?: Reread
) => {
  const latest = seal.children.findLast((c) =>
    endsRun(c, session, endedAt, marker)
  );

  return settle(seal, (run) => ({
    endedAt,
    ending,
    latest: run === latest,
    marker,
    seen,
    session,
    type: "end",
  }));
};

/** Child `session` called a tool: its latest run, if completed, is running again. */
export const resumed = (seal: Seal, session: SessionId) => {
  const latest = seal.children.findLast((c) => c.session === session);

  return settle(seal, (run) => ({
    latest: run === latest,
    session,
    type: "resume",
  }));
};

/**
 * The subagent tool returned for launch `call`. The seal after it, and the child session the saved run names, if it was
 * not withdrawn.
 */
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

/**
 * After a reload, the host's record says session `session` ended as `ending` at `endedAt`: settle each promoted
 * follow-up by its own turn in `messages`, then the outstanding runs that were no follow-up, while the host, read again
 * inside the door, still shows what `seen` read.
 */
export const reconciled = (
  seal: Seal,
  session: SessionId,
  messages: readonly SessionMessage.Info[],
  ending: TerminalStatus,
  endedAt: DateTime.Utc,
  seen: Reread
) => {
  const followed = settle(seal, (run) => {
    const promoted = run.followUp && promotedInput(run, messages);

    return promoted && { ...promoted, seen, session, type: "recover" };
  });

  return (
    finished(followed ?? seal, session, ending, endedAt, "record", seen) ??
    followed
  );
};
