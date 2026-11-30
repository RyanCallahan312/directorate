import { Effect, Schema } from "effect";

import { SessionIdSchema } from "../../platform/host-id.ts";
import {
  budget,
  isNormal,
  PHASE_HEADERS,
  PhaseSchema,
} from "../../workflow/review/window.ts";
import type { Phase, Window } from "../../workflow/review/window.ts";

export const AgentIdSchema = Schema.Literals([
  "directorate_liaison",
  "directorate_auditor",
  "directorate_seat",
  "directorate_compliance",
]);

type AgentId = typeof AgentIdSchema.Type;

const isAgentId = Schema.is(AgentIdSchema);

export const DispatchableIdSchema = AgentIdSchema.pick([
  "directorate_auditor",
  "directorate_seat",
  "directorate_compliance",
]);

export class Agent extends Schema.Class<
  Agent,
  { readonly brand: unique symbol }
>("directorate/Agent")({
  dispatches: Schema.Array(AgentIdSchema),
  id: AgentIdSchema,
  launchableIn: Schema.Array(PhaseSchema),
  orders: Schema.Record(PhaseSchema, Schema.String),
  title: Schema.String,
}) {
  mayDispatch(child: Agent) {
    return this.dispatches.includes(child.id);
  }

  mayLaunch(child: Agent | undefined, phase: Phase) {
    return child
      ? this.mayDispatch(child) && child.launchableIn.includes(phase)
      : isNormal(phase);
  }

  orderFor(phase: Phase) {
    return this.orders[phase];
  }

  is(name: string | undefined) {
    return isAgentId(name) && name === this.id;
  }
}

export const Liaison = Agent.make({
  dispatches: DispatchableIdSchema.literals,
  id: "directorate_liaison",
  launchableIn: [],
  orders: {
    drain:
      "DRAIN: dispatch no new Auditors or Seats; route open entries to Compliance, then call directorate_report",
    locked:
      "LOCKED: <Containment/Window> expired — call directorate_report now",
    normal: "observe and investigate",
  },
  title: "Liaison",
});

export const Auditor = Agent.make({
  dispatches: [],
  id: "directorate_auditor",
  launchableIn: ["normal"],
  orders: {
    drain: "DRAIN: file surviving candidates now and hand off",
    locked: "LOCKED: file final candidates or notes and stop",
    normal: "investigate",
  },
  title: "Auditor",
});

export const SeatAgent = Agent.make({
  dispatches: [],
  id: "directorate_seat",
  launchableIn: ["normal"],
  orders: {
    drain:
      "DRAIN: file surviving candidates now, note what you did not reach, and hand off",
    locked: "LOCKED: file final candidates or notes and stop",
    normal: "review in isolation",
  },
  title: "Directorate Seat",
});

export const Compliance = Agent.make({
  dispatches: [],
  id: "directorate_compliance",
  launchableIn: ["normal", "drain"],
  orders: {
    drain:
      "DRAIN: finish the entry in hand; decide the rest only where evidence is clear, then hand off",
    locked: "LOCKED: record proved verdicts and stop",
    normal: "verify",
  },
  title: "Compliance",
});

const Agents = Schema.Record(AgentIdSchema, Agent).make({
  directorate_auditor: Auditor,
  directorate_compliance: Compliance,
  directorate_liaison: Liaison,
  directorate_seat: SeatAgent,
});

export { SeatAgent as Seat };

export const agentOf = (id: AgentId) => Agents[id];

export const agentNamed = (name: string | undefined) =>
  isAgentId(name) ? agentOf(name) : undefined;

export const dispatchableNamed = (name: string | undefined) => {
  const agent = agentNamed(name);

  return agent && Liaison.dispatches.includes(agent.id) ? agent : undefined;
};

export class Actor extends Schema.Class<
  Actor,
  { readonly brand: unique symbol }
>("directorate/Actor")({
  agent: Schema.String,
  session: SessionIdSchema,
}) {
  get role() {
    return agentNamed(this.agent);
  }
}

const phaseLine = (agent: Agent, phase: Phase, middle: string) =>
  `[${PHASE_HEADERS[phase]}] ${middle} · ${agent.orderFor(phase)}`;

export const budgetLine = Effect.fnUntraced(function* budgetLine(
  agent: Agent,
  window: Window
) {
  const b = yield* budget(window);

  return phaseLine(
    agent,
    b.phase,
    `${b.minutesLeft} min left of ${window.budgetMinutes} · phase ${b.phase}`
  );
});

export const budgetNotice = (agent: Agent, phase: Phase) =>
  phaseLine(agent, phase, `phase ${phase}`);
