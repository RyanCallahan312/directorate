import { Option, Schema } from "effect";

import { Agent, Liaison } from "#agents/agent.ts";
import { PhaseSchema } from "#review/window.ts";
import type { Phase } from "#review/window.ts";

export const AccessRequestSchema = Schema.TaggedUnion({
  DirectorateChild: { child: Schema.toType(Agent) },
  HarnessTool: {},
  OtherSubagent: {},
  OutsideTool: {},
});

type AccessRequest = typeof AccessRequestSchema.Type;

export const checksCallerRole = AccessRequestSchema.isAnyOf([
  "DirectorateChild",
  "HarnessTool",
]);

export const readsCaller = AccessRequestSchema.isAnyOf([
  "DirectorateChild",
  "HarnessTool",
  "OtherSubagent",
]);

const AccessDecisionSchema = Schema.TaggedUnion({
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
      caller?.mayDispatch(child) === true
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
  RefuseIntent: {},
  RefusePhase: { phase: PhaseSchema },
  RefuseUnconfirmed: {},
});

export const launchBudgetDecision = (
  child: Agent | undefined,
  mustConfirm: boolean,
  found: Option.Option<Phase | null>,
  awaitsIntent: boolean
) =>
  Option.match(found, {
    onNone: () =>
      mustConfirm
        ? LaunchBudgetDecisionSchema.cases.RefuseUnconfirmed.make({})
        : LaunchBudgetDecisionSchema.cases.LeaveToHost.make({}),
    onSome: (phase) => {
      if (phase === null) {
        return LaunchBudgetDecisionSchema.cases.LeaveToHost.make({});
      }

      if (!Liaison.mayLaunch(child, phase)) {
        return LaunchBudgetDecisionSchema.cases.RefusePhase.make({ phase });
      }

      return child && awaitsIntent
        ? LaunchBudgetDecisionSchema.cases.RefuseIntent.make({})
        : LaunchBudgetDecisionSchema.cases.LeaveToHost.make({});
    },
  });
