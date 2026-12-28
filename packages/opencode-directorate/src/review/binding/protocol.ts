import { Duration, Schema, Struct } from "effect";

import { Actor } from "#agents/agent.ts";
import { ModelRef } from "#dispatch/seat.ts";
import { SessionIdSchema } from "#platform/host-id.ts";
import { optional, RequestIdSchema, str } from "#platform/platform.ts";
import { StatedIntentSchema } from "#review/brief.ts";
import {
  ModeSchema,
  ProfileNameSchema,
  ScopeSelectorSchema,
} from "#review/request.ts";
import { BudgetMinutesSchema } from "#review/window.ts";
import { Seal } from "#seal/record.ts";
import { SealIdSchema } from "#seal/seal-id.ts";
import { RepoPath, RepoScope } from "#seal/seal.ts";
import { TargetKindSchema } from "#seal/target.ts";

const filters = {
  paths: optional(
    Schema.Array(RepoScope).annotate({
      description:
        "Restrict any comparison or snapshot to literal repository-relative files or directories.",
    })
  ),
  exclude: optional(
    Schema.Array(RepoPath).annotate({
      description: "Exclude literal repository-relative files or directories.",
    })
  ),
  includeUntracked: optional(
    Schema.Boolean.annotate({
      description:
        "Include nonignored new files for working-tree destinations. Defaults to false for unstaged, true otherwise.",
    })
  ),
};

export const SealInputSchema = Schema.Struct({
  abandon: optional(
    Schema.Boolean.annotate({
      description:
        "Close this session's unreported review (its partial report is saved) and seal a new one.",
    })
  ),
  budget_minutes: optional(BudgetMinutesSchema),
  plan: optional(
    Schema.Boolean.annotate({
      description:
        "Preview the exact inventory and reserve the execution budget until the requester confirms with directorate_intent. Expires in 30 minutes.",
    })
  ),
  intent: optional(
    StatedIntentSchema.annotate({
      description:
        "Only what the requester stated about their intent; omit what they did not say. Frozen into the intent brief every Auditor, Seat, and Compliance assignment receives.",
    })
  ),
  profile: optional(
    ProfileNameSchema.annotate({
      description:
        "Freeze the requested profile or the clearest match from the profile descriptions in [directorate settings]. Omit for the configured default when uncertain.",
    })
  ),
  mode: optional(
    ModeSchema.annotate({
      description: "Legacy alias for a built-in profile. Prefer profile.",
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
        "Seal id of a reported review to re-check after fixes: seals its target as it is now (or the target you pass, which must seal the same kind of image in the same repository), keeps what was read in unchanged regions as inherited receipts, and carries its findings for re-decision. A review pinned to a literal commit refuses to re-check unchanged once HEAD has moved: pass target to advance it. Reuses the frozen profile. Takes no profile, scope, mode, or panel.",
    })
  ),
  repo: optional(
    str.annotate({
      description: "Repository directory; defaults to the session's directory.",
    })
  ),
  ...filters,
  scope: optional(
    ScopeSelectorSchema.annotate({
      description: "Built-in preset or configured scope name.",
    })
  ),
  target: optional(
    Schema.Struct({
      ...filters,
      base: optional(str),
      commit: optional(str),
      head: optional(str),
      kind: TargetKindSchema,
      since: optional(
        str.annotate({
          description:
            "For kind since: previous reported seal id; omit for the latest in this working tree.",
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

const StartSchema = Schema.Struct({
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
});

export const OpenInputSchema = Schema.Struct({
  ...StartInputSchema.fields,
  plan: ValidatedBindingSchema,
});

export const OpenedBindingSchema = Schema.Struct({
  seal: DecodedSeal,
  text: Schema.String,
});

export const CommittedInputSchema = Schema.Struct({
  ...BindingInputSchema.fields,
  ...RequestSchema.fields,
  opened: OpenedBindingSchema,
});

export const RetireInputSchema = Schema.Struct({
  ...BindingInputSchema.fields,
  ...RequestSchema.fields,
  prior: Schema.UndefinedOr(DecodedSeal),
});

export const BindingWorkSchema = Schema.TaggedUnion({
  AwaitingCommit: { requestId: DecodedRequestId, start: StartSchema },
  Committed: {
    opened: OpenedBindingSchema,
    prior: Schema.UndefinedOr(DecodedSeal),
    requestId: DecodedRequestId,
  },
  NoChange: {},
});

const BindingRootFields = {
  ...BindingInputSchema.fields,
  accepted: Schema.UndefinedOr(DecodedRequestId),
  clears: Schema.Array(DecodedSealId),
};

export const BindingContextSchema = Schema.Struct({
  ...BindingRootFields,
  work: BindingWorkSchema,
});

const StartingContextSchema = Schema.Struct({
  ...BindingRootFields,
  work: BindingWorkSchema.cases.AwaitingCommit,
});

const CommittedContextSchema = Schema.Struct({
  ...BindingRootFields,
  work: BindingWorkSchema.cases.Committed,
});

export const ClearInputSchema = Schema.Struct({
  ...BindingInputSchema.fields,
  clears: Schema.Array(DecodedSealId),
});

export const ClearedPrefixSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0)
);

export const markerTimeout = Duration.seconds(10);
export const bindingIdleDelay = Duration.seconds(30);

const AwaitingCommitReceipt = BindingWorkSchema.cases.AwaitingCommit.mapFields(
  Struct.omit(["start"])
);

export const admitStart = (
  context: typeof BindingContextSchema.Type,
  event: typeof StartEventSchema.Type
) => ({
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
      finish: { schemas: { context: CommittedContextSchema } },
      mark: { schemas: { context: CommittedContextSchema } },
      open: {
        schemas: {
          context: StartingContextSchema,
          input: ValidatedBindingSchema,
        },
      },
      retirePrior: { schemas: { context: CommittedContextSchema } },
      validate: { schemas: { context: StartingContextSchema } },
    },
  },
  clearing: {},
  idle: { id: "binding.idle", schemas: {} },
  released: {},
} as const;
