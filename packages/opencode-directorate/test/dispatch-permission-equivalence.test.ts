import assert from "node:assert/strict";
import { test } from "node:test";

import { Option } from "effect";

import { refusesCaller } from "../src/feature/agents/access.ts";
import {
  AgentIdSchema,
  agentNamed,
  dispatchableNamed,
  Liaison,
} from "../src/feature/agents/agent.ts";
import type { Agent } from "../src/feature/agents/agent.ts";
import {
  accessDecision,
  AccessDecisionSchema,
  AccessRequestSchema,
  launchBudgetDecision,
  LaunchBudgetDecisionSchema,
  mustConfirmLaunch,
} from "../src/feature/agents/permission-policy.ts";
import { isNormal, PhaseSchema } from "../src/workflow/review/window.ts";
import type { Phase } from "../src/workflow/review/window.ts";

const previous = (
  caller: string | undefined,
  child: Agent | undefined,
  covered: boolean,
  dispatch: boolean,
  lookedUp: boolean,
  phase: Phase | undefined
) => {
  if (covered && refusesCaller(caller, child)) {
    return "caller";
  }

  if (!dispatch) {
    return "host";
  }

  if (!lookedUp) {
    return child || agentNamed(caller) ? "unconfirmed" : "host";
  }

  return phase !== undefined &&
    !(child ? Liaison.mayLaunch(child, phase) : isNormal(phase))
    ? "phase"
    : "host";
};

const requestFor = (
  dispatch: boolean,
  harness: boolean,
  child: Agent | undefined
) => {
  if (dispatch) {
    return child
      ? AccessRequestSchema.cases.DirectorateChild.make({ child })
      : AccessRequestSchema.cases.OtherSubagent.make({});
  }

  return harness
    ? AccessRequestSchema.cases.HarnessTool.make({})
    : AccessRequestSchema.cases.OutsideTool.make({});
};

test("permission equivalence over 10,000 fixed-seed role, target, and lookup facts", () => {
  let seed = 4_044_979_287n;

  const sample = () => {
    seed = (seed * 1_664_525n + 1_013_904_223n) % 4_294_967_296n;

    return Number(seed / 131_072n);
  };

  for (let i = 0; i < 10_000; i += 1) {
    const dispatch = sample() % 2 === 0;
    const harness = sample() % 2 === 0;
    const target = AgentIdSchema.literals[sample() % 7] ?? `target-${i}`;
    const child = dispatch ? dispatchableNamed(target) : undefined;
    const covered = dispatch ? child !== undefined : harness;
    const explicit = AgentIdSchema.literals[sample() % 8];
    const fallback = AgentIdSchema.literals[sample() % 10] ?? `caller-${i}`;

    const caller =
      explicit !== undefined || !(covered || dispatch) ? explicit : fallback;

    const phase = PhaseSchema.literals[sample() % 5];
    const lookedUp = sample() % 3 !== 0;
    const found = lookedUp ? Option.some(phase ?? null) : Option.none();

    const old = previous(caller, child, covered, dispatch, lookedUp, phase);
    const request = requestFor(dispatch, harness, child);

    const next = AccessDecisionSchema.match(
      accessDecision(request, agentNamed(caller)),
      {
        CheckReview: ({ child: namedChild }) =>
          LaunchBudgetDecisionSchema.match(
            launchBudgetDecision(
              namedChild,
              mustConfirmLaunch(namedChild, agentNamed(caller)),
              found
            ),
            {
              LeaveToHost: () => "host",
              RefusePhase: () => "phase",
              RefuseUnconfirmed: () => "unconfirmed",
            }
          ),
        LeaveToHost: () => "host",
        RefuseCaller: () => "caller",
      }
    );

    assert.equal(next, old, `case ${i}`);
  }
});
