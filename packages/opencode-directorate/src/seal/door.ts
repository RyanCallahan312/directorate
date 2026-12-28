import { Effect, Result, Schema } from "effect";

import { Actor, Liaison } from "#agents/agent.ts";
import { Ledger } from "#ledger/entry.ts";
import { isLocked, PhaseSchema } from "#review/window.ts";
import { Seal } from "#seal/record.ts";
import { SealIdSchema } from "#seal/seal-id.ts";

export class SealReported extends Schema.TaggedError<
  SealReported,
  { readonly brand: unique symbol }
>()("SealReported", {
  autoReported: Schema.Boolean,
  seal: SealIdSchema,
}) {
  override get message() {
    return `${this.seal} was already reported${this.autoReported ? " (filed automatically)" : ""}; containment is closed and accepts no further changes. Open a new seal for new work.`;
  }
}

export class NotOwner extends Schema.TaggedError<
  NotOwner,
  { readonly brand: unique symbol }
>()("NotOwner", {
  seal: SealIdSchema,
  tool: Schema.String,
}) {
  override get message() {
    return `Only the session that sealed ${this.seal} may call ${this.tool}.`;
  }
}

export class Lockdown extends Schema.TaggedError<
  Lockdown,
  { readonly brand: unique symbol }
>()("Lockdown", {
  agent: Schema.String,
  seal: SealIdSchema,
  tool: Schema.String,
}) {
  override get message() {
    return `Directorate lockdown: the budget for ${this.seal} is locked, so ${this.tool} no longer runs. ${Liaison.is(this.agent) ? "Call directorate_report now." : "Hand off what you hold now."}`;
  }
}

export class PlanPending extends Schema.TaggedError<
  PlanPending,
  { readonly brand: unique symbol }
>()("PlanPending", { seal: SealIdSchema }) {
  override get message() {
    return `Review plan ${this.seal} is pending. Ask the requester to confirm it, then call directorate_intent before reviewing.`;
  }
}

const permittedDuringPlanning = Schema.is(Schema.Literal("directorate_intent"));

export class ProtocolHold extends Schema.TaggedError<
  ProtocolHold,
  { readonly brand: unique symbol }
>()("ProtocolHold", { message: Schema.String }) {}

export const ProseSchema = Schema.Struct({
  approach: Schema.optional(Schema.String),
  synthesis: Schema.optional(Schema.String),
});

const CallersSchema = Schema.Literals(["participants", "owner"]);

const isOwnerOnly = Schema.is(CallersSchema.pick(["owner"]));

const LockdownCheckSchema = Schema.Literals(["catalog", "exempt"]);

const isCatalogChecked = Schema.is(LockdownCheckSchema.pick(["catalog"]));

const ReportedSchema = Schema.Literals(["refused", "shown"]);

const isShownReported = Schema.is(ReportedSchema.pick(["shown"]));

export class ToolCall extends Schema.TaggedClass<
  ToolCall,
  { readonly brand: unique symbol }
>()("ToolCall", {
  actor: Actor,
  callers: CallersSchema.pipe(
    Schema.withConstructorDefault(
      Effect.succeed(CallersSchema.make("participants"))
    )
  ),
  lockdown: LockdownCheckSchema.pipe(
    Schema.withConstructorDefault(
      Effect.succeed(LockdownCheckSchema.make("catalog"))
    )
  ),
  reported: ReportedSchema.pipe(
    Schema.withConstructorDefault(
      Effect.succeed(ReportedSchema.make("refused"))
    )
  ),
  tool: Schema.String,
}) {
  get ownerOnly() {
    return isOwnerOnly(this.callers);
  }

  get catalogChecked() {
    return isCatalogChecked(this.lockdown);
  }

  get showsReported() {
    return isShownReported(this.reported);
  }
}

export class BackgroundWrite extends Schema.TaggedClass<
  BackgroundWrite,
  { readonly brand: unique symbol }
>()("BackgroundWrite", {}) {}

export const WriterSchema = Schema.Union([ToolCall, BackgroundWrite]).pipe(
  Schema.toTaggedUnion("_tag")
);

export type Writer = typeof WriterSchema.Type;

export const isToolCall = WriterSchema.isAnyOf(["ToolCall"]);

export type Quiet = BackgroundWrite;

const RevisedSchema = Schema.Struct({
  ledger: Schema.optional(Ledger),
  report: Schema.optional(Schema.Undefined),
  seal: Schema.optional(Seal),
});

const FiledSchema = Schema.Struct({
  ledger: Schema.optional(Schema.Undefined),
  report: Schema.String,
  seal: Seal,
});

export type Revision<A> = (
  | typeof RevisedSchema.Type
  | typeof FiledSchema.Type
) & {
  readonly out: A;
};

class RunAndCommit extends Schema.TaggedClass<
  RunAndCommit,
  { readonly brand: unique symbol }
>()("RunAndCommit", {}) {}

class RunReadOnly extends Schema.TaggedClass<
  RunReadOnly,
  { readonly brand: unique symbol }
>()("RunReadOnly", {}) {}

class SkipBody extends Schema.TaggedClass<
  SkipBody,
  { readonly brand: unique symbol }
>()("SkipBody", {}) {}

export const AdmissionDecisionSchema = Schema.Union([
  RunAndCommit,
  RunReadOnly,
  SkipBody,
]).pipe(Schema.toTaggedUnion("_tag"));

export const runsAndCommits = AdmissionDecisionSchema.isAnyOf(["RunAndCommit"]);

export const skipsBody = AdmissionDecisionSchema.isAnyOf(["SkipBody"]);

const runAndCommit = RunAndCommit.make({});
const runReadOnly = RunReadOnly.make({});
const skipBody = SkipBody.make({});

export const AdmissionFactsSchema = Schema.Struct({
  keeps: Schema.Boolean,
  phase: PhaseSchema,
});

const decideToolAdmission = (
  seal: Seal,
  call: ToolCall,
  facts: typeof AdmissionFactsSchema.Type
) => {
  if (seal.reportedAt) {
    return call.showsReported
      ? Result.succeed(runReadOnly)
      : Result.fail(
          new SealReported({
            autoReported: seal.autoReported === true,
            seal: seal.id,
          })
        );
  }

  if (call.ownerOnly && seal.ownerSession !== call.actor.session) {
    return Result.fail(new NotOwner({ seal: seal.id, tool: call.tool }));
  }

  if (seal.planning && !permittedDuringPlanning(call.tool)) {
    return Result.fail(new PlanPending({ seal: seal.id }));
  }

  if (call.catalogChecked && !facts.keeps && isLocked(facts.phase)) {
    return Result.fail(
      new Lockdown({
        agent: call.actor.agent,
        seal: seal.id,
        tool: call.tool,
      })
    );
  }

  return Result.succeed(runAndCommit);
};

export const admit = (
  seal: Seal,
  writer: Writer,
  facts: typeof AdmissionFactsSchema.Type
): Result.Result<
  typeof AdmissionDecisionSchema.Type,
  SealReported | NotOwner | Lockdown | PlanPending
> =>
  WriterSchema.match(writer, {
    BackgroundWrite: () =>
      Result.succeed(seal.reportedAt ? skipBody : runAndCommit),
    ToolCall: (call) => decideToolAdmission(seal, call, facts),
  });
