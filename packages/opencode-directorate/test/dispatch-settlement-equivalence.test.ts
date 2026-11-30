import assert from "node:assert/strict";
import { test } from "node:test";

import { SessionMessage } from "@opencode/schema/session-message";
import { setupEffect } from "@xstate/effect";
import { DateTime, Equal, Match, Schema } from "effect";
import { initialTransition, transition } from "xstate";
import type { EventFromLogic, SnapshotFrom } from "xstate";

import {
  Dispatch,
  followUpPrompt,
  isCompleted,
  isFailedStatus,
  isLaunching,
  isRunning as isDispatchRunning,
  isRunningStatus,
  isTerminal,
  launchTitle,
  ReturnStatusSchema,
  TerminalStatusSchema,
} from "../src/feature/dispatch/lifecycle.ts";
import type { TerminalStatus } from "../src/feature/dispatch/lifecycle.ts";
import * as previous from "../src/feature/dispatch/settlement.ts";
import {
  CallIdSchema,
  MessageIdSchema,
  SessionIdSchema,
} from "../src/platform/host-id.ts";
import type { CallId, MessageId, SessionId } from "../src/platform/host-id.ts";
import {
  createdAt,
  isSucceeded,
  isUserInput,
  turns,
} from "../src/platform/platform.ts";
import type { Seal } from "../src/seal/record.ts";
import { bareSeal } from "./fixtures.ts";

const SightingSchema = Schema.Struct({
  busy: Schema.optional(Schema.DateTimeUtc),
  ended: Schema.Boolean,
  idle: Schema.optional(Schema.DateTimeUtc),
  last: Schema.optional(MessageIdSchema),
});

const RereadSchema = Schema.Struct({
  again: Schema.optional(SightingSchema),
  orphaned: Schema.Boolean,
  read: SightingSchema,
});

type Reread = typeof RereadSchema.Type;

const RunEndSchema = Schema.Struct({
  endedAt: Schema.DateTimeUtc,
  status: TerminalStatusSchema,
});

const EndEvidenceSchema = Schema.TaggedUnion({
  Execution: RunEndSchema.fields,
  Idle: RunEndSchema.fields,
  Record: { ...RunEndSchema.fields, seen: RereadSchema },
});

const EndEvidenceCases = EndEvidenceSchema.cases;

type EndEvidence = typeof EndEvidenceSchema.Type;

const isExecutionEnd = EndEvidenceSchema.isAnyOf(["Execution"]);
const isRecordEnd = EndEvidenceSchema.isAnyOf(["Record"]);

const InboxSchema = Schema.Struct({
  inbox: MessageIdSchema,
  session: SessionIdSchema,
});

const SettlementEventSchemas = {
  cancel: InboxSchema.mapFields((fields) => ({
    ...fields,
    at: Schema.DateTimeUtc,
  })),
  claim: Schema.Struct({
    agent: Schema.String,
    linked: Schema.Boolean,
    session: SessionIdSchema,
    title: Schema.optional(Schema.String),
  }),
  deliver: InboxSchema,
  end: Schema.Struct({
    evidence: EndEvidenceSchema,
    latest: Schema.Boolean,
    session: SessionIdSchema,
  }),
  enqueue: InboxSchema.mapFields((fields) => ({
    ...fields,
    text: Schema.String,
  })),
  recover: InboxSchema.mapFields((fields) => ({
    ...fields,
    ended: Schema.optional(RunEndSchema),
    seen: RereadSchema,
  })),
  resume: Schema.Struct({
    latest: Schema.Boolean,
    session: SessionIdSchema,
  }),
  return: Schema.Struct({
    call: CallIdSchema,
    endedAt: Schema.DateTimeUtc,
    errored: Schema.Boolean,
    outcome: ReturnStatusSchema,
    session: Schema.optional(SessionIdSchema),
  }),
};

const SettlementRunSchema = Schema.Struct({
  run: Schema.toType(Dispatch),
});

const SettlementStates = {
  completed: { id: "dispatch-completed", schemas: {} },
  failed: { id: "dispatch-failed", schemas: {} },
  outstanding: {
    states: {
      launching: { id: "dispatch-launching", schemas: {} },
      running: { id: "dispatch-running", schemas: {} },
    },
  },
  restoring: {},
  withdrawn: { id: "dispatch-withdrawn", schemas: {} },
} as const;

const stands = (seen: Reread) =>
  (seen.orphaned || seen.read.ended) &&
  seen.again !== undefined &&
  seen.read.last === seen.again.last &&
  Equal.equals(seen.read.busy, seen.again.busy) &&
  Equal.equals(seen.read.idle, seen.again.idle);

const queuedAs = (run: Dispatch, inbox: MessageId) =>
  run.followUp?.inbox === inbox && !run.followUp.delivered;

const delivered = (run: Dispatch) => run.followUp?.delivered === true;

const endsRun = (run: Dispatch, session: SessionId, evidence: EndEvidence) =>
  run.session === session &&
  (run.followUp
    ? isExecutionEnd(evidence) && delivered(run)
    : DateTime.toEpochMillis(run.startedAt) <=
      DateTime.toEpochMillis(evidence.endedAt));

const promotedInput = (
  run: Dispatch,
  messages: readonly SessionMessage.Info[]
) => {
  const inbox = run.followUp?.inbox;

  const input = messages.findIndex(
    (message) =>
      isUserInput(message) &&
      (inbox
        ? message.id === inbox
        : message.text === followUpPrompt(run) &&
          createdAt(message) >= DateTime.toEpochMillis(run.startedAt))
  );

  const found = messages[input];

  if (!found) {
    return;
  }

  const [turn] = turns(messages.slice(input + 1));

  return {
    ended:
      turn &&
      RunEndSchema.make({
        endedAt: turn.time.created,
        status: isSucceeded(turn.outcome) ? "completed" : "failed",
      }),
    inbox: found.id,
  };
};

const matchesClaim = (
  run: Dispatch,
  event: typeof SettlementEventSchemas.claim.Type
) =>
  !event.linked &&
  !run.session &&
  run.agent === event.agent &&
  launchTitle(run) === event.title;

const matchesEnqueue = (
  run: Dispatch,
  event: typeof SettlementEventSchemas.enqueue.Type
) =>
  run.session === event.session &&
  run.followUp !== undefined &&
  run.followUp.inbox === undefined &&
  followUpPrompt(run) === event.text;

const endedRun = (
  run: Dispatch,
  status: TerminalStatus,
  endedAt: DateTime.Utc
) => new Dispatch({ ...run, endedAt, status });

const returnedRun = (
  run: Dispatch,
  event: typeof SettlementEventSchemas.return.Type
) => {
  const linked = event.session ?? run.session;
  const sameSession = linked === run.session;
  const settled = sameSession && isTerminal(run);

  const status =
    isFailedStatus(event.outcome) || !settled ? event.outcome : run.status;

  if (sameSession && run.status === status) {
    return;
  }

  return new Dispatch({
    ...run,
    endedAt: isRunningStatus(status)
      ? undefined
      : ((sameSession ? run.endedAt : undefined) ?? event.endedAt),
    session: linked,
    status,
  });
};

const outstandingState = (setup: SettlementSetup) =>
  setup.createStateConfig("outstanding", {
    initial: "launching",
    on: {
      cancel: ({ context: { run }, event }) =>
        run.session === event.session && queuedAs(run, event.inbox)
          ? {
              context: { run: endedRun(run, "failed", event.at) },
              target: "#dispatch-failed",
            }
          : undefined,
      deliver: ({ context: { run }, event }) =>
        run.session === event.session && queuedAs(run, event.inbox)
          ? {
              context: {
                run: new Dispatch({
                  ...run,
                  followUp: { delivered: true, inbox: event.inbox },
                  status: "running",
                }),
              },
              target: "#dispatch-running",
            }
          : undefined,
      end: ({ context: { run }, event: { evidence, session } }) =>
        (!isRecordEnd(evidence) || stands(evidence.seen)) &&
        endsRun(run, session, evidence)
          ? {
              context: {
                run: endedRun(run, evidence.status, evidence.endedAt),
              },
              target: isFailedStatus(evidence.status)
                ? "#dispatch-failed"
                : "#dispatch-completed",
            }
          : undefined,
      recover: ({ context: { run }, event }) => {
        if (
          !stands(event.seen) ||
          run.session !== event.session ||
          !run.followUp ||
          (!event.ended && delivered(run))
        ) {
          return;
        }

        const context = {
          run: new Dispatch({
            ...run,
            followUp: { delivered: true, inbox: event.inbox },
            status: "running",
            ...event.ended,
          }),
        };

        if (!event.ended) {
          return { context, target: "#dispatch-running" };
        }

        return {
          context,
          target: isFailedStatus(event.ended.status)
            ? "#dispatch-failed"
            : "#dispatch-completed",
        };
      },
    },
    states: {
      launching: {
        id: "dispatch-launching",
        on: {
          claim: ({ context: { run }, event }) =>
            matchesClaim(run, event)
              ? {
                  context: {
                    run: new Dispatch({
                      ...run,
                      session: event.session,
                      status: "running",
                    }),
                  },
                  target: "#dispatch-running",
                }
              : undefined,
        },
      },
      running: { id: "dispatch-running" },
    },
  });

const setup = setupEffect({
  schemas: {
    context: SettlementRunSchema,
    events: SettlementEventSchemas,
    input: SettlementRunSchema,
  },
  states: SettlementStates,
});

type SettlementSetup = typeof setup;

const settlement = setup.createMachine({
  context: ({ input }) => input,
  id: "dispatch",
  initial: "restoring",
  on: {
    enqueue: ({ context: { run }, event }) =>
      matchesEnqueue(run, event)
        ? {
            context: {
              run: new Dispatch({ ...run, followUp: { inbox: event.inbox } }),
            },
          }
        : undefined,
    return: ({ context: { run }, event }) => {
      if (run.call !== event.call) {
        return;
      }

      if (isLaunching(run) && event.errored) {
        return { target: "#dispatch-withdrawn" };
      }

      const next = returnedRun(run, event);

      if (!next) {
        return;
      }

      const context = { run: next };

      if (isDispatchRunning(next)) {
        return { context, target: "#dispatch-running" };
      }

      return {
        context,
        target: isCompleted(next) ? "#dispatch-completed" : "#dispatch-failed",
      };
    },
  },
  states: {
    completed: {
      id: "dispatch-completed",
      on: {
        end: ({ context: { run }, event: { evidence, latest, session } }) =>
          endsRun(run, session, evidence) &&
          !isRecordEnd(evidence) &&
          isFailedStatus(evidence.status) &&
          latest &&
          !run.followUp
            ? {
                context: {
                  run: endedRun(run, evidence.status, evidence.endedAt),
                },
                target: "#dispatch-failed",
              }
            : undefined,
        resume: ({ context: { run }, event }) =>
          run.session === event.session && event.latest
            ? {
                context: {
                  run: new Dispatch({
                    ...run,
                    endedAt: undefined,
                    status: "running",
                  }),
                },
                target: "#dispatch-running",
              }
            : undefined,
      },
    },
    failed: { id: "dispatch-failed" },
    outstanding: outstandingState(setup),
    restoring: {
      choice: ({ context: { run } }) => {
        if (isLaunching(run)) {
          return { target: "#dispatch-launching" };
        }

        if (isDispatchRunning(run)) {
          return { target: "#dispatch-running" };
        }

        return {
          target: isCompleted(run) ? "#dispatch-completed" : "#dispatch-failed",
        };
      },
      type: "choice",
    },
    withdrawn: { id: "dispatch-withdrawn", type: "final" },
  },
});

type SettlementSnapshot = SnapshotFrom<typeof settlement>;

const settlementRun = (snapshot: SettlementSnapshot) =>
  snapshot.matches("withdrawn") ? undefined : snapshot.context.run;

const isRestoredLaunch = (snapshot: SettlementSnapshot) =>
  snapshot.matches({ outstanding: "launching" });

const EndMarkerSchema = Schema.Literals(["idle", "execution", "record"]);

type EndMarker = typeof EndMarkerSchema.Type;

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

const launched = (seal: Seal, launch: Dispatch) => {
  const [restored] = initialTransition(settlement, { run: launch });

  return isRestoredLaunch(restored)
    ? seal.withDispatches([...seal.children, launch])
    : undefined;
};

const claimed = (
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

const enqueued = (
  seal: Seal,
  session: SessionId,
  inbox: MessageId,
  text: string
) => settle(seal, () => ({ inbox, session, text, type: "enqueue" }));

const inboxSettled = (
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

const finishedFrom = (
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

const finished = (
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
    Match.when(
      "record",
      () =>
        seen &&
        finishedFrom(
          seal,
          session,
          EndEvidenceCases.Record.make({ endedAt, seen, status })
        )
    ),
    Match.exhaustive
  );

const resumed = (seal: Seal, session: SessionId) => {
  const latest = seal.children.findLast((c) => c.session === session);

  return settle(seal, (run) => ({
    latest: run === latest,
    session,
    type: "resume",
  }));
};

const returned = (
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

const reconciled = (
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

const encode = Schema.encodeSync(Dispatch);

const outcomes = ["completed", "failed", "running"] as const;
const statuses = ["launching", ...outcomes] as const;

const compare = (
  before: Seal,
  old: Seal | undefined,
  candidate: Seal | undefined,
  at: number
) => {
  assert.equal(candidate === undefined, old === undefined, `no-op ${at}`);
  assert.deepEqual(
    candidate?.children.map((run) => encode(run)),
    old?.children.map((run) => encode(run)),
    `wire ${at}`
  );
  assert.deepEqual(
    candidate?.children.map((run) => before.children.indexOf(run)),
    old?.children.map((run) => before.children.indexOf(run)),
    `identity ${at}`
  );
};

const sampleRun = (sample: () => number, child: SessionId, inbox: MessageId) =>
  new Dispatch({
    agent: sample() % 2 ? "directorate_auditor" : "directorate_compliance",
    call: CallIdSchema.make(`call-${sample() % 3}`),
    description: sample() % 3 ? "" : "description",
    endedAt: sample() % 3 ? undefined : DateTime.makeUnsafe(1002),
    followUp:
      sample() % 4
        ? undefined
        : {
            delivered: sample() % 2 === 0,
            inbox: sample() % 3 ? inbox : undefined,
          },
    prompt: `test ${sample() % 100}`,
    session: sample() % 3 ? child : undefined,
    startedAt: DateTime.makeUnsafe(995 + (sample() % 10)),
    status: statuses[sample() % 4] ?? "launching",
  });

const sampleHistory = (
  sample: () => number,
  run: Dispatch,
  inbox: MessageId,
  unrelated: MessageId,
  time: DateTime.Utc
) => {
  const promoted = SessionMessage.User.make({
    id: sample() % 3 ? inbox : unrelated,
    text: sample() % 3 ? followUpPrompt(run) : run.prompt,
    time: { created: time },
    type: "user",
  });

  const turn = SessionMessage.Idle.make({
    id: unrelated,
    outcome: sample() % 2 ? "succeeded" : "failed",
    time: { created: DateTime.add(time, { milliseconds: 2 }) },
    type: "idle",
  });

  const ended = sample() % 3 !== 0;
  const messages = ended ? [promoted, turn] : [promoted];

  const read = {
    busy: time,
    ended,
    idle: ended ? turn.time.created : undefined,
    last: messages.at(-1)?.id,
  };

  return {
    messages,
    seen: {
      again:
        sample() % 3
          ? { ...read, last: sample() % 3 ? read.last : inbox }
          : undefined,
      orphaned: sample() % 2 > 0,
      read,
    },
  };
};

test("settlement equivalence over 10,000 fixed-seed correlated child lists", () => {
  let seed = 554_035_423n;

  const sample = () => {
    seed = (seed * 1_664_525n + 1_013_904_223n) % 4_294_967_296n;

    return Number(seed / 131_072n);
  };

  const child = SessionIdSchema.make("ses_equivalent");
  const foreign = SessionIdSchema.make("ses_foreign");
  const inbox = MessageIdSchema.make("msg_equivalent");
  const unrelated = MessageIdSchema.make("msg_unrelated");
  const time = DateTime.makeUnsafe(1000);

  for (let index = 0; index < 10_000; index += 1) {
    const target = sampleRun(sample, child, inbox);

    const sibling = new Dispatch({
      ...target,
      call: sample() % 4 ? CallIdSchema.make("another-call") : target.call,
      session: sample() % 3 ? foreign : target.session,
      status: statuses[sample() % 4] ?? "launching",
    });

    const seal = bareSeal({
      children: sample() % 2 ? [target, sibling] : [sibling, target],
    });

    const session = sample() % 4 ? child : foreign;
    const text = sample() % 3 ? followUpPrompt(target) : "other prompt";
    const title = sample() % 3 ? launchTitle(target) : "other title";
    const message = sample() % 3 ? inbox : unrelated;
    const ending = sample() % 2 ? "completed" : "failed";
    const marker = sample() % 2 ? "execution" : "idle";
    const didDeliver = sample() % 2 === 0;
    const result = outcomes[sample() % 3] ?? "running";
    const errored = sample() % 5 === 0;
    const call = sample() % 3 ? target.call : CallIdSchema.make("unknown");

    const { messages, seen } = sampleHistory(
      sample,
      target,
      inbox,
      unrelated,
      time
    );

    const oldReturn = previous.returned(
      seal,
      call,
      session,
      result,
      time,
      errored
    );

    const nextReturn = returned(seal, call, session, result, time, errored);

    compare(
      seal,
      previous.launched(seal, target),
      launched(seal, target),
      index
    );
    compare(
      seal,
      previous.claimed(seal, session, target.agent, title),
      claimed(seal, session, target.agent, title),
      index
    );
    compare(
      seal,
      previous.enqueued(seal, session, message, text),
      enqueued(seal, session, message, text),
      index
    );
    compare(
      seal,
      previous.inboxSettled(seal, session, message, didDeliver, time),
      inboxSettled(seal, session, message, didDeliver, time),
      index
    );
    compare(
      seal,
      previous.finished(seal, session, ending, time, marker),
      finished(seal, session, ending, time, marker),
      index
    );
    compare(
      seal,
      previous.reconciled(seal, session, messages, ending, time, seen),
      reconciled(seal, session, messages, ending, time, seen),
      index
    );
    compare(
      seal,
      previous.resumed(seal, session),
      resumed(seal, session),
      index
    );
    compare(seal, oldReturn.seal, nextReturn.seal, index);
    assert.equal(oldReturn.child, nextReturn.child, `result child ${index}`);
  }
});
