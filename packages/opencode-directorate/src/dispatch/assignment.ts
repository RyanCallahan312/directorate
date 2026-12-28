import { flow, Option, Result, Schema, Struct } from "effect";
import type { DateTime } from "effect";

import {
  Auditor,
  Compliance,
  DispatchableIdSchema,
  SeatAgent,
} from "#agents/agent.ts";
import { openSeat } from "#dispatch/panel.ts";
import { Dispatch, isOutstanding, seatName } from "#dispatch/run.ts";
import {
  asEntryId,
  LensSchema,
  VerificationTargetSchema,
} from "#ledger/entry.ts";
import type { Ledger, Lens } from "#ledger/entry.ts";
import { SessionIdSchema } from "#platform/host-id.ts";
import type { CallId } from "#platform/host-id.ts";
import { modePermits, permittedLenses } from "#review/routing.ts";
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

export type Assignment = typeof AssignmentSchema.Type;

const continues = AssignmentSchema.isAnyOf(["Continue"]);

export const decodeAssignment = flow(
  Schema.decodeUnknownOption(AssignmentInputSchema),
  Option.map(({ sessionID, ...assignment }) =>
    sessionID
      ? AssignmentSchema.cases.Continue.make({ ...assignment, sessionID })
      : AssignmentSchema.cases.Fresh.make(assignment)
  )
);

export class InvalidAssignment extends Schema.TaggedError<
  InvalidAssignment,
  { readonly brand: unique symbol }
>()("InvalidAssignment", { message: Schema.String }) {}

const LENS_LINE = /^\s*lens\s*:(?<lenses>.*)$/gimu;

const LENS_SEPARATOR = /\s*(?:[,;/&+|]|\band\b|\s)\s*/iu;

const decodeLens = Schema.decodeUnknownOption(LensSchema);

const lensesNamed = (prompt: string) =>
  [...prompt.matchAll(LENS_LINE)].flatMap((line) =>
    (line.groups?.["lenses"] ?? "").split(LENS_SEPARATOR).filter(Boolean)
  );

const refuse = (message: string) =>
  Result.fail(new InvalidAssignment({ message }));

/**
 * The single lens a specialist launch binds to. A fresh Auditor names exactly one lens the review's
 * mode permits and settings leave enabled; a follow-up keeps its run's lens. Other agents take none.
 */
export const assignedLens = (
  assignment: Assignment,
  seal: Seal
): Result.Result<Lens | undefined, InvalidAssignment> => {
  if (!Auditor.is(assignment.agent)) {
    return Result.succeed(undefined);
  }

  if (continues(assignment)) {
    return Result.succeed(
      seal.children.findLast((c) => c.session === assignment.sessionID)?.lens
    );
  }

  const permitted = permittedLenses(seal.mode, seal.lensesOff);
  const choices = `one of: ${permitted.join(", ")}`;
  const named = lensesNamed(assignment.prompt ?? "");
  const [only, ...more] = named;

  if (only === undefined) {
    return refuse(
      `Each ${Auditor.id} assignment needs exactly one "lens:" line (${choices}). Nothing was dispatched.`
    );
  }

  if (more.length) {
    return refuse(
      `Each ${Auditor.id} takes exactly one lens; this assignment names ${named.length} (${named.join(", ")}). Dispatch one ${Auditor.id} per lens. Nothing was dispatched.`
    );
  }

  const lens = Option.getOrUndefined(decodeLens(only.toLowerCase()));

  if (!lens) {
    return refuse(
      `"${only}" is not a Directorate lens; use ${choices}. Nothing was dispatched.`
    );
  }

  if (seal.lensesOff?.includes(lens) === true) {
    return refuse(
      `The ${lens} lens is disabled for this review (directorate.jsonc); use ${choices}. Nothing was dispatched.`
    );
  }

  return modePermits(seal.mode, lens)
    ? Result.succeed(lens)
    : refuse(
        `The ${lens} lens is not part of a ${seal.mode} review; use ${choices}. Nothing was dispatched.`
      );
};

export const registeredRun = (
  assignment: Assignment,
  call: CallId,
  startedAt: DateTime.Utc,
  seal: Seal,
  awaited: boolean,
  lens: Lens | undefined
) => {
  const { agent, description, model, prompt } = assignment;

  const base = {
    agent,
    call,
    lens,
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
        awaited && SeatAgent.is(agent) && !(model !== undefined && model !== "")
          ? openSeat(seal)
          : undefined;

      return new Dispatch({
        ...base,
        description:
          automatic !== undefined && automatic !== ""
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
  startedAt: DateTime.Utc,
  lens: Lens | undefined
) => {
  const followUpFields = continues(assignment)
    ? {
        followUp: {},
        session: assignment.sessionID,
      }
    : {};

  return new Dispatch({
    agent: assignment.agent,
    call,
    description: assignment.description,
    lens,
    ...followUpFields,
    model: assignment.model,
    prompt: assignment.prompt ?? "",
    startedAt,
    status: "launching",
  });
};

const entriesLine = /^[\t ]*entries[\t ]*:[\t ]*(?<entries>[^\n]*)$/gimu;
const bracketed = /^\[(?<ids>[^\]\n]*)\]$/u;

export const verificationIds = (assignment: Assignment) => {
  const lines = [...(assignment.prompt ?? "").matchAll(entriesLine)];
  const text = lines[0]?.groups?.["entries"]?.trim() ?? "";

  const body = text.startsWith("[")
    ? bracketed.exec(text)?.groups?.["ids"]
    : text;

  const parsed =
    lines.length === 1 && body !== undefined
      ? body.split(",").map((id) => id.trim())
      : [];

  return Compliance.is(assignment.agent) && lines.length > 0
    ? parsed
    : undefined;
};

/** Parse only the explicit assignment, never references to other findings in free text. */
export const bindVerification = (
  run: Dispatch,
  ids: readonly string[],
  seal: Seal,
  ledger: Ledger
) => {
  if (seal.children.some((child) => child.call === run.call)) {
    return new InvalidAssignment({
      message:
        "This verification call was already registered. Check readiness before dispatching.",
    });
  }

  const targets: (typeof VerificationTargetSchema.Type)[] = [];

  for (const raw of ids) {
    const entry = ledger.entryById(Option.getOrUndefined(asEntryId(raw)));

    if (!entry || entry.isGateAdvised || entry.isDuplicate) {
      return new InvalidAssignment({
        message: `Invalid verification entry "${raw}". Check the current dossier before dispatching.`,
      });
    }

    const target = VerificationTargetSchema.make({
      id: entry.id,
      revision: entry.revision,
    });

    if (
      targets.some((t) => t.id === entry.id) ||
      seal.children.some(
        (child) =>
          isOutstanding(child) &&
          child.verification?.some(
            (t) => t.id === entry.id && t.revision === entry.revision
          ) === true
      )
    ) {
      return new InvalidAssignment({
        message: `${entry.id} already has an active assignment. Wait for its return.`,
      });
    }

    targets.push(target);
  }

  const [first, ...others] = targets;

  if (!first) {
    return new InvalidAssignment({ message: "Name the entries to verify." });
  }

  return new Dispatch(
    Struct.assign(run, {
      prompt: `${run.prompt}\nVerification call: ${run.call} (pass as call with each verdict or return).`,
      verification: [first, ...others] as const,
    })
  );
};
