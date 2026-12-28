import type { PermissionEvaluation } from "@opencode/plugin/effect/permission";
import type { SessionContext } from "@opencode/plugin/effect/session";
import { Duration, Effect, Option } from "effect";

import {
  agentNamed,
  budgetNotice,
  dispatchableNamed,
  Liaison,
} from "#agents/agent.ts";
import type { Agent } from "#agents/agent.ts";
import {
  accessDecision,
  AccessRequestSchema,
  checksCallerRole,
  isCallerRefused,
  launchBudgetDecision,
  LaunchBudgetDecisionSchema,
  mustConfirmLaunch,
  needsReviewCheck,
  readsCaller,
} from "#agents/permission-policy.ts";
import {
  bindHostAdapter,
  beforeHookDeadline,
  HOOK_DEADLINE,
  Host,
  isSubagentTool,
  pastHookDeadline,
  ToolCatalog,
} from "#platform/platform.ts";
import { budget, isLocked, PHASE_STAGES } from "#review/window.ts";
import type { Seal } from "#seal/record.ts";
import { SessionRouting } from "#seal/seal.ts";

const LIAISON_ONLY = `Only ${Liaison.id} runs a Directorate review: it seals, reads, dispatches its own Auditors, Seats, and Compliance, and returns the Directive. Dispatch ${Liaison.id} with the target and focus, and relay its Directive verbatim. If you already dispatched one, send the follow-up to that session instead of starting another. To re-check after fixes, send that session a follow-up asking for a re-check, or dispatch a new Liaison with the seal id from the Directive's Containment line.`;

const dropTools = Effect.fnUntraced(function* dropTools<E, R>(
  event: SessionContext,
  drops: (name: string) => Effect.Effect<boolean, E, R>
) {
  for (const name of Object.keys(event.tools ?? {})) {
    if (yield* drops(name)) {
      Reflect.deleteProperty(event.tools, name);
    }
  }
});

export const withholdHarness = Effect.fnUntraced(function* withholdHarness(
  event: SessionContext
) {
  if (agentNamed(event.agent)) {
    return false;
  }

  const catalog = yield* ToolCatalog;

  yield* dropTools(event, catalog.harness);

  return true;
});

const keepAtLockdown = Effect.fnUntraced(function* keepAtLockdown(
  event: SessionContext
) {
  const catalog = yield* ToolCatalog;

  yield* dropTools(event, (name) =>
    Effect.map(catalog.keeps(event.agent, name), (keeps) => !keeps)
  );
});

export const lockdown = Effect.fnUntraced(function* lockdown(
  event: SessionContext,
  seal: Seal
) {
  const b = yield* budget(seal.window);

  if (seal.planning) {
    event.system.push({
      text: isLocked(b.phase)
        ? `[DIRECTORATE // PLAN] Proposal expired. Replace it with directorate_seal and abandon:true before reviewing.`
        : `[DIRECTORATE // PLAN] Await requester confirmation, then use directorate_intent. The execution budget is reserved.`,
      type: "text",
    });

    return;
  }

  if (!isLocked(b.phase)) {
    return;
  }

  event.system.push({
    text: budgetNotice(agentNamed(event.agent) ?? Liaison, b.phase),
    type: "text",
  });

  yield* keepAtLockdown(event);
});

export const restrictUnconfirmedRequest = Effect.fnUntraced(
  function* restrictUnconfirmedRequest(event: SessionContext) {
    event.system.push({
      text: `[DIRECTORATE] This review's budget could not be confirmed in time for this request, so it offers only the tools kept at lockdown, as if the budget were locked. If it is not, the next request offers every tool again.`,
      type: "text",
    });

    yield* keepAtLockdown(event);
  }
);

const sessionAgentBeforeHookDeadline = (
  routing: SessionRouting["Service"],
  sessionID: Parameters<SessionRouting["Service"]["agent"]>[0],
  covered: boolean
) =>
  routing
    .agent(sessionID)
    .pipe(
      beforeHookDeadline(`the record of ${sessionID}`),
      pastHookDeadline(
        undefined,
        covered
          ? "the caller is refused"
          : "the host's own rules decide the launch"
      )
    );

const permissionRequest = Effect.fnUntraced(function* permissionRequest(
  catalog: ToolCatalog["Service"],
  action: string,
  target: string
) {
  if (isSubagentTool(action)) {
    const child = dispatchableNamed(target);

    return child
      ? AccessRequestSchema.cases.DirectorateChild.make({ child })
      : AccessRequestSchema.cases.OtherSubagent.make({});
  }

  return (yield* catalog.harness(action))
    ? AccessRequestSchema.cases.HarnessTool.make({})
    : AccessRequestSchema.cases.OutsideTool.make({});
});

const checkLaunchBudget = Effect.fnUntraced(function* checkLaunchBudget(
  routing: SessionRouting["Service"],
  event: PermissionEvaluation,
  target: string,
  child: Agent | undefined,
  mustConfirm: boolean
) {
  const seal = yield* routing
    .hinted(event.sessionID)
    .pipe(
      Effect.asSome,
      pastHookDeadline(
        Option.none<Seal | undefined>(),
        mustConfirm
          ? "the dispatch is refused until its review's budget is confirmed"
          : "the host's own rules decide the launch"
      )
    );

  const reviewPhase = yield* Option.match(seal, {
    onNone: () => Effect.succeedNone,
    onSome: (confirmed) =>
      confirmed
        ? budget(confirmed.window).pipe(
            Effect.map(({ phase }) => Option.some(phase))
          )
        : Effect.succeedSome(null),
  });

  const awaitsIntent = Option.exists(seal, (found) =>
    Boolean(found?.awaitsIntent)
  );

  LaunchBudgetDecisionSchema.match(
    launchBudgetDecision(child, mustConfirm, reviewPhase, awaitsIntent),
    {
      LeaveToHost: () => null,
      RefuseIntent: () => {
        event.effect = "deny";
        event.message = `Directorate intent check: <We/The Directorate> refuse new ${target || "subagent"} dispatches until the requester confirms the intent brief. Ask them about the conflicts the seal listed, then call directorate_intent with their answer.`;
      },
      RefusePhase: ({ phase }) => {
        event.effect = "deny";
        event.message = `Directorate ${PHASE_STAGES[phase]} (${phase}): <We/The Directorate> deny new ${target || "subagent"} dispatches. Verify what you hold and call directorate_report.`;
      },
      RefuseUnconfirmed: () => {
        event.effect = "deny";
        event.message = `Directorate: <We/The Directorate> could not confirm this review's budget within ${Duration.format(HOOK_DEADLINE)}, so the ${target || "subagent"} dispatch is refused for now. Nothing changed: dispatch it again.`;
      },
    }
  );
});

export const registerAccess = Effect.fnUntraced(function* registerAccess() {
  const host = yield* Host;
  const routing = yield* SessionRouting;
  const catalog = yield* ToolCatalog;
  const { hook } = yield* bindHostAdapter<never>();

  yield* host.permission.hook(
    "evaluate",
    hook("evaluate", function* onEvaluate(event) {
      const target = event.resources?.[0] ?? "";
      const request = yield* permissionRequest(catalog, event.action, target);

      const caller =
        event.agent !== undefined || !readsCaller(request)
          ? event.agent
          : yield* sessionAgentBeforeHookDeadline(
              routing,
              event.sessionID,
              checksCallerRole(request)
            );

      const role = agentNamed(caller);
      const decision = accessDecision(request, role);

      if (isCallerRefused(decision)) {
        event.effect = "deny";
        event.message = LIAISON_ONLY;

        return;
      }

      if (needsReviewCheck(decision)) {
        const mustConfirm = mustConfirmLaunch(decision.child, role);

        yield* checkLaunchBudget(
          routing,
          event,
          target,
          decision.child,
          mustConfirm
        );
      }
    })
  );
});
