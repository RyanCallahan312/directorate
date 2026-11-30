// The door's primitives: who writes to a review (the writers), what a transition hands back (the revisions), how the door
// admits a writer, and why it refuses one. Pure: the door in sessions.ts, and whatever hosts the review later, compute the
// facts `admit` needs and act on what it answers.
import { Effect, Result, Schema } from "effect";

import { Actor, Liaison } from "../feature/agents/agent.ts";
import { Ledger } from "../feature/ledger/entry.ts";
import { isLocked, PhaseSchema } from "../workflow/review/window.ts";
import { Seal } from "./record.ts";
import { SealIdSchema } from "./seal-id.ts";

/** A reported seal accepts no changes. */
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

/** An owner-only tool called from a session other than the one that sealed. */
export class NotOwner extends Schema.TaggedError<
  NotOwner,
  { readonly brand: unique symbol }
>()("NotOwner", {
  seal: SealIdSchema,
  tool: Schema.String,
}) {
  override get message() {
    return `Only the session that sealed ${this.seal} may call ${this.tool}. To take over an interrupted review, call directorate_seal with resume: "${this.seal}".`;
  }
}

/** Once the budget locks, a tool the caller's agent does not keep at lockdown no longer runs. */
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

/** A protocol gate of directorate_report pushes back: the Liaison reads why, and calling again proceeds. */
export class ProtocolHold extends Schema.TaggedError<
  ProtocolHold,
  { readonly brand: unique symbol }
>()("ProtocolHold", { message: Schema.String }) {}

/** The Liaison's prose a Directive is filed with: whether the approach fits, and the synthesis, both optional. */
export const ProseSchema = Schema.Struct({
  approach: Schema.optional(Schema.String),
  synthesis: Schema.optional(Schema.String),
});

// ---------- writers ----------
// Who writes to a review decides which of the root's guards apply. Guards apply to an open seal. A reported seal accepts
// no change from any writer but the ship link; each meets it in its own way: refused, left alone silently, or shown
// read-only.

/** Who may make a tool call: any participant in the review, or only the session that sealed it. */
const CallersSchema = Schema.Literals(["participants", "owner"]);

const isOwnerOnly = Schema.is(CallersSchema.pick(["owner"]));

/** Whether a tool call is checked against the ToolCatalog once the budget locks, or exempt. */
const LockdownCheckSchema = Schema.Literals(["catalog", "exempt"]);

const isCatalogChecked = Schema.is(LockdownCheckSchema.pick(["catalog"]));

/** What a reported seal does to a tool call: refuses it, or shows the seal and saves nothing. */
const ReportedSchema = Schema.Literals(["refused", "shown"]);

const isShownReported = Schema.is(ReportedSchema.pick(["shown"]));

/**
 * A tool call by `actor`. On an open seal, owner-only tools (`callers: "owner"`) need the session that sealed it, and once
 * the budget locks only the tools the ToolCatalog says the caller's agent keeps still run (unless `lockdown: "exempt"`).
 * A reported seal refuses it (SealReported), or, for a tool that shows a reported seal (`reported: "shown"`), lets it read
 * the seal while saving nothing.
 */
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
  /** Only the session that sealed may make it. */
  get ownerOnly() {
    return isOwnerOnly(this.callers);
  }

  /** Once the budget locks, it runs only if the ToolCatalog says the caller's agent keeps the tool. */
  get catalogChecked() {
    return isCatalogChecked(this.lockdown);
  }

  /** On a reported seal, it runs and saves nothing instead of being refused. */
  get showsReported() {
    return isShownReported(this.reported);
  }
}

/** Dispatch updates and unattended filing: a reported seal is left alone, silently. */
export class BackgroundWrite extends Schema.TaggedClass<
  BackgroundWrite,
  { readonly brand: unique symbol }
>()("BackgroundWrite", {}) {}

/**
 * The review's own recovery wake for a stalled Liaison: a reported seal is left alone, silently, and once the seal is loaded nothing
 * interrupts the change, so a wake is never sent without its intent and acknowledgement around it.
 */
export class RecoveryWake extends Schema.TaggedClass<
  RecoveryWake,
  { readonly brand: unique symbol }
>()("RecoveryWake", {}) {}

/** Ship stamping its id on the seal it was handed at sealing: written whatever the seal's state. */
export class ShipLink extends Schema.TaggedClass<
  ShipLink,
  { readonly brand: unique symbol }
>()("ShipLink", {}) {}

/** Resuming or taking over a review: the transition knows the actor and refuses a reported seal itself. */
export class Takeover extends Schema.TaggedClass<
  Takeover,
  { readonly brand: unique symbol }
>()("Takeover", {}) {}

export const WriterSchema = Schema.Union([
  ToolCall,
  BackgroundWrite,
  RecoveryWake,
  ShipLink,
  Takeover,
]).pipe(Schema.toTaggedUnion("_tag"));

export type Writer = typeof WriterSchema.Type;

export const isToolCall = WriterSchema.isAnyOf(["ToolCall"]);

export const isRecoveryWake = WriterSchema.isAnyOf(["RecoveryWake"]);

/** Writers that leave a reported seal alone: the door returns nothing for them then. */
export type Quiet = BackgroundWrite | RecoveryWake;

// ---------- revisions ----------

/** What a transition changed: the seal and ledger it rebuilt (absent: unchanged, nothing written). */
export const RevisedSchema = Schema.Struct({
  ledger: Schema.optional(Ledger),
  report: Schema.optional(Schema.Undefined),
  seal: Schema.optional(Seal),
});

/** Filing the Directive: the reported seal and its report, written together. It hands back no ledger. */
export const FiledSchema = Schema.Struct({
  ledger: Schema.optional(Schema.Undefined),
  report: Schema.String,
  seal: Seal,
});

/** What a transition hands the door: what it changed or filed, and its output. */
export type Revision<A> = (
  | typeof RevisedSchema.Type
  | typeof FiledSchema.Type
) & {
  readonly out: A;
};

// ---------- admission ----------

/**
 * How the door admits a writer: "write" runs the transition and saves what it hands back, "read" runs it and saves
 * nothing, "skip" does not run it.
 */
export const AdmissionSchema = Schema.Literals(["write", "read", "skip"]);

export type Admission = typeof AdmissionSchema.Type;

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

/**
 * What the door has worked out before it admits a writer: whether the caller's agent keeps the tool at lockdown (by the
 * ToolCatalog; only a ToolCall reads it), and the seal's budget phase now.
 */
export const AdmissionFactsSchema = Schema.Struct({
  keeps: Schema.Boolean,
  phase: PhaseSchema,
});

/** How a writer that leaves a reported seal alone is admitted. */
const quietly = (seal: Seal) =>
  Result.succeed(AdmissionSchema.make(seal.reportedAt ? "skip" : "write"));

/** A tool call's guards: what a reported seal does to it, then owner-only, then lockdown. */
const called = (
  seal: Seal,
  call: ToolCall,
  facts: typeof AdmissionFactsSchema.Type
) => {
  if (seal.reportedAt) {
    return call.showsReported
      ? Result.succeed(AdmissionSchema.make("read"))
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

  // A model step that began before the deadline still sees the tools stripped at lockdown: the door checks at admission.
  if (call.catalogChecked && !facts.keeps && isLocked(facts.phase)) {
    return Result.fail(
      new Lockdown({
        agent: call.actor.agent,
        seal: seal.id,
        tool: call.tool,
      })
    );
  }

  return Result.succeed(AdmissionSchema.make("write"));
};

/**
 * Whether `writer` may change `seal`, given `facts`: "write" runs the transition and saves what it hands back, "read" runs
 * it on a reported seal and saves nothing, "skip" leaves a reported seal alone without running it; or why it may not.
 */
export const legacyAdmit = (
  seal: Seal,
  writer: Writer,
  facts: typeof AdmissionFactsSchema.Type
): Result.Result<Admission, SealReported | NotOwner | Lockdown> =>
  WriterSchema.match(writer, {
    BackgroundWrite: () => quietly(seal),
    RecoveryWake: () => quietly(seal),
    ShipLink: () => Result.succeed(AdmissionSchema.make("write")),
    Takeover: () =>
      Result.succeed(AdmissionSchema.make(seal.reportedAt ? "read" : "write")),
    ToolCall: (call) => called(seal, call, facts),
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
  SealReported | NotOwner | Lockdown
> =>
  WriterSchema.match(writer, {
    BackgroundWrite: () =>
      Result.succeed(seal.reportedAt ? skipBody : runAndCommit),
    RecoveryWake: () =>
      Result.succeed(seal.reportedAt ? skipBody : runAndCommit),
    ShipLink: () => Result.succeed(runAndCommit),
    Takeover: () =>
      Result.succeed(seal.reportedAt ? runReadOnly : runAndCommit),
    ToolCall: (call) => decideToolAdmission(seal, call, facts),
  });
