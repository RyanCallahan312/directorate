import { Option, Schema } from "effect";

import { PhaseSchema } from "../../workflow/review/window.ts";
import type { Phase } from "../../workflow/review/window.ts";
import { Agent, Liaison } from "./agent.ts";

export const AccessRequestSchema = Schema.TaggedUnion({
  DirectorateChild: { child: Schema.toType(Agent) },
  HarnessTool: {},
  OtherSubagent: {},
  OutsideTool: {},
});

export type AccessRequest = typeof AccessRequestSchema.Type;

export const checksCallerRole = AccessRequestSchema.isAnyOf([
  "DirectorateChild",
  "HarnessTool",
]);

export const readsCaller = AccessRequestSchema.isAnyOf([
  "DirectorateChild",
  "HarnessTool",
  "OtherSubagent",
]);

export const AccessDecisionSchema = Schema.TaggedUnion({
  CheckReview: {
    child: Schema.optionalKey(Schema.toType(Agent)),
  },
  LeaveToHost: {},
  RefuseCaller: {},
});

export const isCallerRefused = AccessDecisionSchema.isAnyOf(["RefuseCaller"]);
export const needsReviewCheck = AccessDecisionSchema.isAnyOf(["CheckReview"]);

export const accessDecision = (
  request: AccessRequest,
  caller: Agent | undefined
) =>
  AccessRequestSchema.match(request, {
    DirectorateChild: ({ child }) =>
      caller?.mayDispatch(child)
        ? AccessDecisionSchema.cases.CheckReview.make({ child })
        : AccessDecisionSchema.cases.RefuseCaller.make({}),
    HarnessTool: () =>
      caller
        ? AccessDecisionSchema.cases.LeaveToHost.make({})
        : AccessDecisionSchema.cases.RefuseCaller.make({}),
    OtherSubagent: () => AccessDecisionSchema.cases.CheckReview.make({}),
    OutsideTool: () => AccessDecisionSchema.cases.LeaveToHost.make({}),
  });

export const mustConfirmLaunch = (
  child: Agent | undefined,
  caller: Agent | undefined
) => child !== undefined || caller !== undefined;

export const LaunchBudgetDecisionSchema = Schema.TaggedUnion({
  LeaveToHost: {},
  RefusePhase: { phase: PhaseSchema },
  RefuseUnconfirmed: {},
});

export const launchBudgetDecision = (
  child: Agent | undefined,
  mustConfirm: boolean,
  found: Option.Option<Phase | null>
) =>
  Option.match(found, {
    onNone: () =>
      mustConfirm
        ? LaunchBudgetDecisionSchema.cases.RefuseUnconfirmed.make({})
        : LaunchBudgetDecisionSchema.cases.LeaveToHost.make({}),
    onSome: (phase) =>
      phase === null || Liaison.mayLaunch(child, phase)
        ? LaunchBudgetDecisionSchema.cases.LeaveToHost.make({})
        : LaunchBudgetDecisionSchema.cases.RefusePhase.make({ phase }),
  });
