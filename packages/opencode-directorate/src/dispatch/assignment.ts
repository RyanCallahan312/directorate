import { flow, Option, Schema } from "effect";
import type { DateTime } from "effect";

import { DispatchableIdSchema, SeatAgent } from "#agents/agent.ts";
import { openSeat } from "#dispatch/panel.ts";
import { Dispatch, seatName } from "#dispatch/run.ts";
import { SessionIdSchema } from "#platform/host-id.ts";
import type { CallId } from "#platform/host-id.ts";
import type { Seal } from "#seal/record.ts";

const fields = {
  agent: DispatchableIdSchema,
  description: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  prompt: Schema.optional(Schema.String),
};

const AssignmentInputSchema = Schema.Struct({
  ...fields,
  sessionID: Schema.optional(SessionIdSchema),
});

const AssignmentSchema = Schema.TaggedUnion({
  Continue: { ...fields, sessionID: SessionIdSchema },
  Fresh: fields,
});

type Assignment = typeof AssignmentSchema.Type;

const continues = AssignmentSchema.isAnyOf(["Continue"]);

export const decodeAssignment = flow(
  Schema.decodeUnknownOption(AssignmentInputSchema),
  Option.map(({ sessionID, ...assignment }) =>
    sessionID
      ? AssignmentSchema.cases.Continue.make({ ...assignment, sessionID })
      : AssignmentSchema.cases.Fresh.make(assignment)
  )
);

export const registeredRun = (
  assignment: Assignment,
  call: CallId,
  startedAt: DateTime.Utc,
  seal: Seal,
  awaited: boolean
) => {
  const { agent, description, model, prompt } = assignment;

  const base = {
    agent,
    call,
    prompt: prompt ?? "",
    startedAt,
    status: "launching",
  } as const;

  return AssignmentSchema.match(assignment, {
    Continue: ({ sessionID }) => {
      const prior = seal.children.findLast((c) => c.session === sessionID);

      return new Dispatch({
        ...base,
        description: description ?? prior?.description,
        followUp: {},
        model: model ?? prior?.model,
        session: sessionID,
      });
    },
    Fresh: () => {
      const automatic =
        awaited && SeatAgent.is(agent) && !model ? openSeat(seal) : undefined;

      return new Dispatch({
        ...base,
        description: automatic
          ? `${description ?? SeatAgent.title} · ${seatName(automatic)}`
          : description,
        model: automatic ?? model,
      });
    },
  });
};

export const unassignedRun = (
  assignment: Assignment,
  call: CallId,
  startedAt: DateTime.Utc
) =>
  new Dispatch({
    agent: assignment.agent,
    call,
    description: assignment.description,
    ...(continues(assignment) && {
      followUp: {},
      session: assignment.sessionID,
    }),
    model: assignment.model,
    prompt: assignment.prompt ?? "",
    startedAt,
    status: "launching",
  });
