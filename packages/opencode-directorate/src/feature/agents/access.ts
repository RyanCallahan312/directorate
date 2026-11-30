// Access: only Directorate agents call the review tools, only the Liaison dispatches, no new Auditors or Seats in drain,
// nothing new once locked; and what each agent still holds in its session prefix.
import type { SessionContext } from "@opencode/plugin/effect/session";
import { Duration, Effect, Option } from "effect";

import {
  bindHostAdapter,
  beforeHookDeadline,
  HOOK_DEADLINE,
  Host,
  isSubagentTool,
  pastHookDeadline,
  ToolCatalog,
} from "../../platform/platform.ts";
import type { Seal } from "../../seal/record.ts";
import { Sessions } from "../../seal/seal.ts";
import {
  budget,
  isLocked,
  isNormal,
  PHASE_STAGES,
} from "../../workflow/review/window.ts";
import {
  agentNamed,
  budgetNotice,
  dispatchableNamed,
  Liaison,
} from "./agent.ts";
import type { Agent } from "./agent.ts";

/** Why another agent may not use the review harness: the Liaison runs the whole review, so callers dispatch it. */
const LIAISON_ONLY = `Only ${Liaison.id} runs a Directorate review: it seals, reads, dispatches its own Auditors, Seats, and Compliance, and returns the Directive. Dispatch ${Liaison.id} with the target and focus, and relay its Directive verbatim. If you already dispatched one, send the follow-up to that session instead of starting another. To re-check after fixes, send that session a follow-up asking for a re-check, or dispatch a new Liaison with the seal id from the Directive's Containment line.`;

/** Removes from the request's tools each one `drops` holds for. */
const dropTools = <E, R>(
  event: SessionContext,
  drops: (name: string) => Effect.Effect<boolean, E, R>
) =>
  Effect.gen(function* dropEach() {
    for (const name of Object.keys(event.tools ?? {})) {
      if (yield* drops(name)) {
        Reflect.deleteProperty(event.tools, name);
      }
    }
  });

/** True for a request of an agent outside The Directorate, whose tools then keep only those to configure and export. */
export const withholdHarness = Effect.fnUntraced(function* withholdHarness(
  event: SessionContext
) {
  if (agentNamed(event.agent)) {
    return false;
  }

  const catalog = yield* ToolCatalog;

  // Other agents can configure and export without getting the review harness.
  yield* dropTools(event, catalog.harness);

  return true;
});

/** Keeps in the request only the tools its agent keeps at lockdown. */
const keepAtLockdown = Effect.fnUntraced(function* keepAtLockdown(
  event: SessionContext
) {
  const catalog = yield* ToolCatalog;

  yield* dropTools(event, (name) =>
    Effect.map(catalog.keeps(event.agent, name), (keeps) => !keeps)
  );
});

/** Once the seal's budget is locked: the lockdown notice, and only the tools the agent keeps at lockdown. */
export const lockdown = Effect.fnUntraced(function* lockdown(
  event: SessionContext,
  seal: Seal
) {
  const b = yield* budget(seal.window);

  if (!isLocked(b.phase)) {
    return;
  }

  // Unknown agents read the Liaison's notice.
  event.system.push({
    text: budgetNotice(agentNamed(event.agent) ?? Liaison, b.phase),
    type: "text",
  });

  yield* keepAtLockdown(event);
});

/**
 * A Directorate agent's request whose review the hook could not resolve within its deadline: it may be locked, so the
 * request is built as at lockdown, conservatively, for this request only: only the tools the agent keeps at lockdown,
 * and a notice that says why (not that the budget is spent). The next request, once the review is resolved, is built as
 * the budget's phase says. Two costs: the changed tool list invalidates the prompt cache for this request and the next,
 * and an agent with no review yet is built so too (a Liaison that has not sealed loses `directorate_seal` for it).
 */
export const unconfirmed = Effect.fnUntraced(function* unconfirmed(
  event: SessionContext
) {
  event.system.push({
    text: `[DIRECTORATE] This review's budget could not be confirmed in time for this request, so it offers only the tools kept at lockdown, as if the budget were locked. If it is not, the next request offers every tool again.`,
    type: "text",
  });

  yield* keepAtLockdown(event);
});

/**
 * Whether `caller` is refused a review-harness tool or, when `child` is set, the dispatch of that Directorate subagent:
 * any caller that does not resolve to a Directorate agent is, including one neither the request nor the session's
 * record names, and so is a Directorate agent that does not dispatch `child`. Dispatching the Liaison and every
 * non-harness tool are not asked here; the host's own rules decide them.
 */
export const refusesCaller = (
  caller: string | undefined,
  child: Agent | undefined
) => {
  const by = agentNamed(caller);

  return child ? !by?.dispatches.includes(child.id) : !by;
};

/**
 * The agent of session `sessionID`, as the host records it, within the hook's deadline: none past it, which refuses a
 * `covered` call and leaves any other launch to the host's own rules.
 */
const sessionAgent = (
  sessions: Sessions["Service"],
  sessionID: Parameters<Sessions["Service"]["agent"]>[0],
  covered: boolean
) =>
  sessions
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

/**
 * Only the Liaison dispatches Auditors, Seats, and Compliance, and only Directorate agents call the review tools. No new
 * Auditors or Seats once the budget drains; Compliance stays available until lock.
 */
export const registerAccess = Effect.fnUntraced(function* registerAccess() {
  const host = yield* Host;
  const sessions = yield* Sessions;
  const catalog = yield* ToolCatalog;
  const { hook } = yield* bindHostAdapter<never>();

  yield* host.permission.hook(
    "evaluate",
    hook("evaluate", function* onEvaluate(event) {
      const target = String(event.resources?.[0] ?? "");
      const dispatching = isSubagentTool(event.action);
      const child = dispatching ? dispatchableNamed(target) : undefined;

      const covered = dispatching
        ? child !== undefined
        : yield* catalog.harness(event.action);

      // A request that names no agent is the session's agent's, as the host resolves it, asked only when a rule below
      // needs it. With neither, a covered call is refused, and so is one whose session's record the host did not hand
      // over within the hook's deadline; any other dispatch is then taken as outside The Directorate.
      const caller =
        event.agent !== undefined || !(covered || dispatching)
          ? event.agent
          : yield* sessionAgent(sessions, event.sessionID, covered);

      if (covered && refusesCaller(caller, child)) {
        event.effect = "deny";
        event.message = LIAISON_ONLY;

        return;
      }

      if (!dispatching) {
        return;
      }

      // A Directorate dispatch (a Directorate subagent, or any subagent a Directorate agent launches) whose review the
      // hook could not confirm within its deadline is refused, retryably: the budget is never waived for lack of time.
      const directorate =
        child !== undefined || agentNamed(caller) !== undefined;

      const found = yield* sessions
        .hinted(event.sessionID)
        .pipe(
          Effect.asSome,
          pastHookDeadline(
            Option.none<Seal | undefined>(),
            directorate
              ? "the dispatch is refused until its review's budget is confirmed"
              : "the host's own rules decide the launch"
          )
        );

      if (Option.isNone(found)) {
        if (directorate) {
          event.effect = "deny";
          event.message = `Directorate: <We/The Directorate> could not confirm this review's budget within ${Duration.format(HOOK_DEADLINE)}, so the ${target || "subagent"} dispatch is refused for now. Nothing changed: dispatch it again.`;
        }

        return;
      }

      // No review: the host's own rules decide the launch.
      const seal = found.value;

      if (!seal) {
        return;
      }

      const b = yield* budget(seal.window);

      // Any other subagent launches only while the budget is normal, as Auditors and Seats do.
      const launchable = child
        ? Liaison.mayLaunch(child, b.phase)
        : isNormal(b.phase);

      if (!launchable) {
        event.effect = "deny";
        event.message = `Directorate ${PHASE_STAGES[b.phase]} (${b.phase}): <We/The Directorate> deny new ${target || "subagent"} dispatches. Verify what you hold and call directorate_report.`;
      }
    })
  );
});
