import { Arbitrary, Schema } from "effect";

export const SessionNameSchema = Schema.Literals(["A", "B"]);

export const CallNameSchema = Schema.Literals(["c1", "c2", "c3"]);

/** The follow-up's own inbox item, or another marked prompt in the same session that belongs to no call. */
export const ItemNameSchema = Schema.Literals(["followUp", "foreign"]);

const InboxActionSchema = Schema.Literals(["Enqueue", "Deliver", "Cancel"]);

export const EndingSchema = Schema.Literals([
  "succeeded",
  "failed",
  "interrupted",
  "idle",
]);

export const ReturnSchema = Schema.Literals([
  "running",
  "completed",
  "failed",
  "error",
]);

/** The subagent tool returns for a call: its child still running, completed, failed, or the tool itself errored. */
export const ReturnedStep = Schema.TaggedStruct("Returned", {
  call: CallNameSchema,
  outcome: ReturnSchema,
});

/** The follow-up's own prompt is queued in session A's inbox. */
export const EnqueueStep = Schema.TaggedStruct("Enqueue", {});

/** The follow-up's own prompt leaves the inbox into session A (queued first if it never was). */
export const DeliverStep = Schema.TaggedStruct("Deliver", {});

/** The follow-up's own prompt is cancelled in the inbox (queued first if it never was). */
const CancelStep = Schema.TaggedStruct("Cancel", {});

/** A marked prompt that belongs to no call moves through session A's inbox. */
const ForeignStep = Schema.TaggedStruct("Foreign", {
  action: InboxActionSchema,
});

/** A session's execution ends. */
export const EndStep = Schema.TaggedStruct("End", {
  ending: EndingSchema,
  session: SessionNameSchema,
});

const MissableSchema = Schema.Union([
  EnqueueStep,
  DeliverStep,
  CancelStep,
  EndStep,
]).pipe(Schema.toTaggedUnion("_tag"));

/** The host records a step, but its event never reaches the plugin, as one lost across a reload. */
export const MissedStep = Schema.TaggedStruct("Missed", {
  step: MissableSchema,
});

/** A child calls a tool: its session works again. */
export const ResumeStep = Schema.TaggedStruct("Resume", {
  session: SessionNameSchema,
});

/** The host's clock moves on a millisecond. */
export const TickStep = Schema.TaggedStruct("Tick", {});

/** A child's execution begins with a tool call and ends, in the same millisecond; the plugin hears the end if `told`. */
export const TurnStep = Schema.TaggedStruct("Turn", {
  ending: EndingSchema,
  session: SessionNameSchema,
  told: Schema.Boolean,
});

/** The Liaison waits or files: the review settles runs the host records as finished whose end it never heard. */
export const LookStep = Schema.TaggedStruct("Look", {});

/** A host step the plugin may hear live. */
const LiveSchema = Schema.Union([
  LookStep,
  ReturnedStep,
  EnqueueStep,
  DeliverStep,
  CancelStep,
  ForeignStep,
  EndStep,
  MissedStep,
  ResumeStep,
  TickStep,
  TurnStep,
]).pipe(Schema.toTaggedUnion("_tag"));

export type Generated = typeof LiveSchema.Type;

/** The plugin reloads: a new instance over the same host and storage. */
const ReloadStep = Schema.TaggedStruct("Reload", {});

/** How many generated live steps may overlap one recovery sweep's read and its write. */
const MAX_DURING = 2;

/**
 * How many of the sweep's reads of a session may pass before the barrier holds one. The sweep reads a session's history,
 * its record, and, once nothing executes it here, its record again, always before its lock: holding a read under the
 * lock would leave the overlapping live steps waiting on it.
 */
const MAX_SKIP = 2;

/**
 * The recovery sweep, with up to `MAX_DURING` generated live steps overlapping its read of session `hold` after `skip`
 * others of it, and its write.
 */
export const RecoverStep = Schema.TaggedStruct("Recover", {
  during: Schema.Array(LiveSchema).check(Schema.isMaxLength(MAX_DURING)),
  hold: SessionNameSchema,
  skip: Schema.Int.check(Schema.isBetween({ maximum: MAX_SKIP, minimum: 0 })),
});

const CommandSchema = Schema.Union([
  ...LiveSchema.members,
  ReloadStep,
  RecoverStep,
]).pipe(Schema.toTaggedUnion("_tag"));

type Command = typeof CommandSchema.Type;

/** The Liaison's subagent call: a fresh launch, or the follow-up to session A. */
export const LaunchStep = Schema.TaggedStruct("Launch", {
  call: CallNameSchema,
});

/** OpenCode creates a fresh launch's child session, titled as the launch. */
export const CreatedStep = Schema.TaggedStruct("Created", {
  session: SessionNameSchema,
});

export const TraceStepSchema = Schema.Union([
  ...CommandSchema.members,
  LaunchStep,
  CreatedStep,
]).pipe(Schema.toTaggedUnion("_tag"));

export type TraceStep = typeof TraceStepSchema.Type;

/** A live step as the host applies it: which inbox item moves, and whether the plugin hears of it. */
export const InboxMove = Schema.TaggedStruct("InboxMove", {
  action: InboxActionSchema,
  item: ItemNameSchema,
  told: Schema.Boolean,
});

export const HostEnd = Schema.TaggedStruct("HostEnd", {
  ending: EndingSchema,
  session: SessionNameSchema,
  told: Schema.Boolean,
});

export const HostStepSchema = Schema.Union([
  LookStep,
  ReturnedStep,
  InboxMove,
  HostEnd,
  ResumeStep,
  TickStep,
]).pipe(Schema.toTaggedUnion("_tag"));

export type HostStep = typeof HostStepSchema.Type;

export type InboxAction = typeof InboxActionSchema.Type;

const own = (action: InboxAction, told: boolean) =>
  InboxMove.make({ action, item: "followUp", told });

const missedOf = (step: typeof MissableSchema.Type) =>
  MissableSchema.match(step, {
    Cancel: () => own("Cancel", false),
    Deliver: () => own("Deliver", false),
    End: ({ ending, session }) =>
      HostEnd.make({ ending, session, told: false }),
    Enqueue: () => own("Enqueue", false),
  });

/** The host steps a generated step takes, in order; a turn is a resume and an end. */
export const hostStepsOf = (cmd: Generated): readonly HostStep[] =>
  LiveSchema.match(cmd, {
    Cancel: () => [own("Cancel", true)],
    Deliver: () => [own("Deliver", true)],
    End: ({ ending, session }) => [
      HostEnd.make({ ending, session, told: true }),
    ],
    Enqueue: () => [own("Enqueue", true)],
    Look: (look) => [look],
    Foreign: ({ action }) => [
      InboxMove.make({ action, item: "foreign", told: true }),
    ],
    Missed: ({ step }) => [missedOf(step)],
    Resume: (resume) => [resume],
    Returned: (returned) => [returned],
    Tick: (tick) => [tick],
    Turn: ({ ending, session, told }) => [
      ResumeStep.make({ session }),
      HostEnd.make({ ending, session, told }),
    ],
  });

/** Steps before the follow-up to session A is launched, and after. */
export interface Scenario {
  readonly after: readonly Command[];
  readonly before: readonly Command[];
}

const MAX_BEFORE = 4;

export const MAX_AFTER = 16;

/** One of `choices`, each as likely as its weight; it shrinks toward the first. */
const weighted = <A>(
  first: readonly [number, Arbitrary.Arbitrary<A>],
  ...rest: readonly (readonly [number, Arbitrary.Arbitrary<A>])[]
) => {
  const choices = [first, ...rest];
  const total = choices.reduce((sum, [weight]) => sum + weight, 0);

  return Arbitrary.flatMap(
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: total - 1, minimum: 0 }))
    ),
    (roll) => {
      let left = roll;

      for (const [weight, arbitrary] of choices) {
        if (left < weight) {
          return arbitrary;
        }

        left -= weight;
      }

      return first[1];
    }
  );
};

/** A missed step: mostly an execution's end, which only the host's record keeps. */
const missed = Arbitrary.map(
  weighted<typeof MissableSchema.Type>(
    [1, Arbitrary.schema(EnqueueStep)],
    [1, Arbitrary.schema(DeliverStep)],
    [1, Arbitrary.schema(CancelStep)],
    [3, Arbitrary.schema(EndStep)]
  ),
  (step) => MissedStep.make({ step })
);

/**
 * A live step. A child mostly calls tools and ends turns, and the clock rarely moves between them, so most steps share
 * a millisecond with the one before: a tick is a rare step of its own, never implied.
 */
const liveCommand = weighted<Generated>(
  [1, Arbitrary.schema(TickStep)],
  [3, Arbitrary.schema(LookStep)],
  [2, Arbitrary.schema(ReturnedStep)],
  [1, Arbitrary.schema(EnqueueStep)],
  [1, Arbitrary.schema(DeliverStep)],
  [1, Arbitrary.schema(CancelStep)],
  [1, Arbitrary.schema(ForeignStep)],
  [3, Arbitrary.schema(EndStep)],
  [3, missed],
  [3, Arbitrary.schema(ResumeStep)],
  [10, Arbitrary.schema(TurnStep)]
);

/** A live step racing a sweep's read: mostly a child beginning new work. */
const racingCommand = weighted<Generated>(
  [1, Arbitrary.schema(TickStep)],
  [1, Arbitrary.schema(ReturnedStep)],
  [1, Arbitrary.schema(EnqueueStep)],
  [1, Arbitrary.schema(DeliverStep)],
  [1, Arbitrary.schema(CancelStep)],
  [1, Arbitrary.schema(ForeignStep)],
  [2, Arbitrary.schema(EndStep)],
  [2, missed],
  [14, Arbitrary.schema(ResumeStep)],
  [2, Arbitrary.schema(TurnStep)]
);

/** A recovery sweep holding one of its reads of either session before its lock, overlapped by live steps. */
const recoverCommand = Arbitrary.map(
  Arbitrary.all({
    during: Arbitrary.array(racingCommand, {
      maxLength: MAX_DURING,
      minLength: 1,
    }),
    hold: Arbitrary.schema(SessionNameSchema),
    skip: Arbitrary.schema(RecoverStep.fields.skip),
  }),
  ({ during, hold, skip }) => RecoverStep.make({ during, hold, skip })
);

const command = weighted<Command>(
  [26, liveCommand],
  [1, Arbitrary.schema(ReloadStep)],
  [8, recoverCommand]
);

export const scenarios = Arbitrary.all({
  after: Arbitrary.array(command, { maxLength: MAX_AFTER }),
  before: Arbitrary.array(command, { maxLength: MAX_BEFORE }),
});
