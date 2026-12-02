import { Duration, Function, Schema, Struct } from "effect";

import { Actor } from "../../../feature/agents/agent.ts";
import { ModelRef } from "../../../feature/dispatch/seat.ts";
import { SessionIdSchema } from "../../../platform/host-id.ts";
import { optional, RequestIdSchema, str } from "../../../platform/platform.ts";
import { Seal } from "../../../seal/record.ts";
import { SealIdSchema } from "../../../seal/seal-id.ts";
import { RepoScope } from "../../../seal/seal.ts";
import { TargetKindSchema } from "../../../seal/target.ts";
import { ModeSchema, ReviewScopeSchema } from "../request.ts";
import { BudgetMinutesSchema } from "../window.ts";
import { PendingChangeSchema } from "./intent.ts";

export const SealInputSchema = Schema.Struct({
  abandon: optional(
    Schema.Boolean.annotate({
      description:
        "Close this session's unreported review (its partial report is saved) and seal a new one.",
    })
  ),
  budget_minutes: optional(BudgetMinutesSchema),
  mode: optional(
    ModeSchema.annotate({
      description:
        "Omit to use the configured default (directorate.json), else default.",
    })
  ),
  panel: optional(
    Schema.Boolean.annotate({
      description:
        "Panel review: several models (Directorate Seats) each review the whole change independently. true when the user asks for a panel or several models, false when they ask for one model; omit to use the configured default.",
    })
  ),
  panel_models: optional(
    Schema.Array(ModelRef).annotate({
      description:
        "The panel's models, only when the user names them (implies panel).",
    })
  ),
  question: optional(
    str.annotate({
      description: "The user's focus, if any; shown in the report.",
    })
  ),
  recheck: optional(
    str.annotate({
      description:
        "Seal id of a reported review to re-check after fixes: seals its target as it is now, keeps what was read in unchanged regions, and carries its findings for re-decision. Takes no target, scope, mode, or panel.",
    })
  ),
  repo: optional(
    str.annotate({
      description: "Repository directory; defaults to the session's directory.",
    })
  ),
  resume: optional(
    str.annotate({
      description:
        "Seal id of an unreported review to take over instead of sealing a new one.",
    })
  ),
  scope: optional(ReviewScopeSchema),
  ship: optional(
    str.annotate({
      description:
        "Only for an initial /directorate-ship review: copy the ship ID from the calling session. Omit on other reviews and re-checks.",
    })
  ),
  target: optional(
    Schema.Struct({
      base: optional(str),
      commit: optional(str),
      head: optional(str),
      kind: TargetKindSchema,
      paths: optional(
        Schema.Array(RepoScope).annotate({
          description:
            "Literal file or directory restrictions, supported only by local and paths targets.",
        })
      ),
      pr: optional(str),
    })
  ),
});

export type SealInput = typeof SealInputSchema.Type;

const DecodedSeal = Schema.toType(Seal);
const DecodedSealId = Schema.toType(SealIdSchema);
const DecodedSession = Schema.toType(SessionIdSchema);
const DecodedRequestId = Schema.toType(RequestIdSchema);

export const BindingInputSchema = Schema.Struct({ session: DecodedSession });
export const RequestSchema = Schema.Struct({ requestId: DecodedRequestId });

export const StartSchema = Schema.Struct({
  actor: Schema.toType(Actor),
  request: Schema.toType(SealInputSchema),
});

export const StartEventSchema = Schema.Struct({
  ...StartSchema.fields,
  ...RequestSchema.fields,
});

export const ClearMarkerEventSchema = Schema.Struct({ sealId: DecodedSealId });

export const StartInputSchema = Schema.Struct({
  ...BindingInputSchema.fields,
  ...RequestSchema.fields,
  start: StartSchema,
});

const PriorFields = { prior: Schema.UndefinedOr(DecodedSeal) };

export const ValidatedBindingSchema = Schema.TaggedUnion({
  FreshBinding: PriorFields,
  RecheckBinding: { ...PriorFields, earlier: DecodedSeal },
  ResumeBinding: { ...PriorFields, resume: DecodedSealId },
});

export const ReserveInputSchema = Schema.Struct({
  ...StartInputSchema.fields,
  plan: ValidatedBindingSchema,
});

export const ReservedBindingSchema = Schema.Struct({
  plan: ValidatedBindingSchema,
  proposed: DecodedSealId,
});

export const OpenInputSchema = Schema.Struct({
  ...StartInputSchema.fields,
  ...ReservedBindingSchema.fields,
});

const OpenedFields = { seal: DecodedSeal };
const LiveSummaryFields = { ...OpenedFields, text: Schema.String };

export const OpenedBindingSchema = Schema.TaggedUnion({
  CapturedBinding: LiveSummaryFields,
  ResumedBinding: {
    ...LiveSummaryFields,
    previousOwner: Schema.UndefinedOr(DecodedSession),
  },
});

const LiveCommitFields = {
  opened: OpenedBindingSchema,
  plan: ValidatedBindingSchema,
  requestId: DecodedRequestId,
  start: StartSchema,
};

const RecoveredCommitFields = {
  ...OpenedFields,
  change: Schema.toType(PendingChangeSchema),
  prior: Schema.UndefinedOr(DecodedSeal),
};

export const BindingRecoveredSchema = Schema.TaggedUnion({
  ClearReportedMarker: { sealId: DecodedSealId },
  NoPendingBinding: {},
  RecoveredCommit: RecoveredCommitFields,
  RetainedIntentConflict: {},
});

export const CommittedBindingSchema = Schema.TaggedUnion({
  LiveCommit: LiveCommitFields,
  RecoveredCommit: RecoveredCommitFields,
});

export const OpenOutputSchema = CommittedBindingSchema.cases.LiveCommit;

export const RetireInputSchema = Schema.Struct({
  ...BindingInputSchema.fields,
  prior: Schema.UndefinedOr(DecodedSeal),
  requestId: Schema.UndefinedOr(DecodedRequestId),
});

export const CommittedInputSchema = Schema.Struct({
  ...BindingInputSchema.fields,
  commit: CommittedBindingSchema,
});

export const FinishInputSchema = Schema.Struct({
  ...CommittedInputSchema.fields,
  marked: Schema.Boolean,
});

const ServingCases = {
  AfterMarker: { commit: CommittedBindingSchema, marked: Schema.Boolean },
  AwaitingCommit: {
    requestId: DecodedRequestId,
    start: StartSchema,
  },
  BeforeMarker: { commit: CommittedBindingSchema },
  NoChange: {},
};

export const BindingWorkSchema = Schema.TaggedUnion(ServingCases);

const BindingRootFields = {
  ...BindingInputSchema.fields,
  accepted: Schema.UndefinedOr(DecodedRequestId),
  clears: Schema.Array(DecodedSealId),
};

export const BindingContextSchema = Schema.Struct({
  ...BindingRootFields,
  work: BindingWorkSchema,
});

export const StartingContextSchema = Schema.Struct({
  ...BindingRootFields,
  work: BindingWorkSchema.cases.AwaitingCommit,
});

export const MarkingContextSchema = Schema.Struct({
  ...BindingRootFields,
  work: BindingWorkSchema.cases.BeforeMarker,
});

export const PublishingContextSchema = Schema.Struct({
  ...BindingRootFields,
  work: BindingWorkSchema.cases.AfterMarker,
});

export const ClearInputSchema = Schema.Struct({
  ...BindingInputSchema.fields,
  clears: Schema.Array(DecodedSealId),
});

export const ClearedPrefixSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0)
);

export const MarkerWrittenSchema = Schema.Boolean;
export const NoOutputSchema = Schema.Void;

export type BindingContext = typeof BindingContextSchema.Type;

export const markerTimeout = Duration.seconds(10);

export const resetBindingChange = (
  context: BindingContext
): BindingContext => ({
  ...context,
  work: BindingWorkSchema.cases.NoChange.make({}),
});

const liveRequest = (commit: typeof CommittedBindingSchema.Type) =>
  CommittedBindingSchema.match(commit, {
    LiveCommit: ({ requestId }) => requestId,
    RecoveredCommit: Function.constUndefined,
  });

export const servingRequest = (work: typeof BindingWorkSchema.Type) =>
  BindingWorkSchema.match(work, {
    AfterMarker: ({ commit }) => liveRequest(commit),
    AwaitingCommit: ({ requestId }) => requestId,
    BeforeMarker: ({ commit }) => liveRequest(commit),
    NoChange: Function.constUndefined,
  });

export const retiring = (
  session: (typeof BindingInputSchema.Type)["session"],
  commit: typeof CommittedBindingSchema.Type
) =>
  CommittedBindingSchema.match(commit, {
    LiveCommit: ({ plan, requestId }) => ({
      prior: plan.prior,
      requestId,
      session,
    }),
    RecoveredCommit: ({ prior }) => ({ prior, requestId: undefined, session }),
  });

export const bindingIdleDelay = Duration.seconds(30);

const AwaitingCommitReceipt = BindingWorkSchema.cases.AwaitingCommit.mapFields(
  Struct.omit(["start"])
);

export const admitStart = (
  context: BindingContext,
  event: typeof StartEventSchema.Type
): BindingContext => ({
  ...context,
  accepted: event.requestId,
  work: {
    ...AwaitingCommitReceipt.make({ requestId: event.requestId }),
    start: { actor: event.actor, request: event.request },
  },
});

export const bindingStates = {
  changing: {
    states: {
      finish: { schemas: { context: PublishingContextSchema } },
      link: { schemas: { context: PublishingContextSchema } },
      mark: { schemas: { context: MarkingContextSchema } },
      openOrTake: {
        schemas: {
          context: StartingContextSchema,
          input: ReservedBindingSchema,
        },
      },
      reserve: {
        schemas: {
          context: StartingContextSchema,
          input: ValidatedBindingSchema,
        },
      },
      retirePrior: {
        id: "binding.changing.retirePrior",
        schemas: { context: MarkingContextSchema },
      },
      validate: { schemas: { context: StartingContextSchema } },
    },
  },
  clearing: {
    states: {
      draining: {},
      yielding: {},
    },
  },
  conflict: {},
  idle: { id: "binding.idle", schemas: {} },
  recovering: {},
  released: { id: "binding.released", schemas: {} },
} as const;
