import { createHash } from "node:crypto";

import { Arbitrary, Effect } from "effect";

import type { Scenario } from "./dispatch-scenarios.ts";
import {
  HostStepSchema,
  liveSteps,
  MAX_AFTER,
  scenarios,
} from "./dispatch-scenarios.ts";
import type { Script, Step } from "./script.ts";
import { hashScript } from "./script.ts";
import type { Command, Turn } from "./ship-turns.ts";
import { expand, shipTurns } from "./ship-turns.ts";

const lead = "ses_lead";
const owner = "ses_liaison";
const child = "ses_auditor";
const liaison = "directorate_liaison";
const auditor = "directorate_auditor";
const seal = "$seal";
const fixedSeal = "directorate-20260101000000-c0c0c0";

const activate = { op: "activate" } as const;

const close = { op: "close" } as const;

const barrier = { op: "barrier" } as const;

const reload = { op: "reload" } as const;

const caller = {
  agent: "build",
  notification: "emit",
  op: "sessionCreate",
  session: lead,
} as const;

const reviewer = {
  agent: liaison,
  notification: "emit",
  op: "sessionCreate",
  session: owner,
} as const;

const look = {
  agent: liaison,
  input: { seal },
  name: "directorate_report",
  op: "tool",
  session: owner,
} as const;

const sealLocal = {
  agent: liaison,
  bindSeal: "seal",
  input: { budget_minutes: 2, mode: "default", target: { kind: "local" } },
  name: "directorate_seal",
  op: "tool",
  session: owner,
} as const;

const submitShip = {
  delivery: "queue",
  name: "directorate-ship",
  op: "command",
  session: lead,
  text: "--scope local",
} as const;

const context = {
  name: "session.context",
  op: "hook",
  payload: { agent: liaison, system: [], tools: {} },
  session: owner,
} as const;

export const filingReplayScript: Script = {
  steps: [
    activate,
    caller,
    reviewer,
    submitShip,
    barrier,
    {
      fixture: "filingReplay",
      op: "seedStored",
      seal: fixedSeal,
      session: owner,
    },
    { ...look, input: { seal: fixedSeal } },
    barrier,
    reload,
    { ...look, input: { seal: fixedSeal } },
    barrier,
    close,
    barrier,
  ],
};

const heldSubmit: Script = {
  steps: [
    activate,
    caller,
    barrier,
    {
      op: "hold",
      point: { kind: "admission", session: lead },
      slot: "admission",
    },
    { ...submitShip, task: "submit" },
    { op: "entered", slot: "admission" },
    { op: "release", slot: "admission" },
    { op: "join", task: "submit" },
    barrier,
    {
      action: "deliver",
      message: "$latest",
      notification: "emit",
      op: "inboxSettle",
      session: lead,
    },
    {
      ...context,
      payload: { agent: "build", system: [], tools: {} },
      session: lead,
    },
    barrier,
    close,
    barrier,
  ],
};

export const ciScripts: readonly Script[] = [filingReplayScript, heldSubmit];

const recheckOverdue: Script = {
  steps: [
    activate,
    reviewer,
    sealLocal,
    barrier,
    { ms: 60_000, op: "advance" },
    context,
    barrier,
    { ms: 60_000, op: "advance" },
    context,
    barrier,
    { ms: 120_000, op: "advance" },
    barrier,
    look,
    { op: "edit", path: "src/a.ts", text: "export const a = 3\n" },
    { ...sealLocal, bindSeal: "recheck", input: { recheck: seal } },
    barrier,
    close,
    barrier,
  ],
};

const takeover: Script = {
  steps: [
    activate,
    reviewer,
    sealLocal,
    barrier,
    { ...reviewer, session: "ses_successor" },
    { ...sealLocal, input: { resume: seal }, session: "ses_successor" },
    barrier,
    reload,
    { ...context, session: "ses_successor" },
    barrier,
    close,
    barrier,
  ],
};

const leaseLoss: Script = {
  steps: [
    activate,
    reviewer,
    sealLocal,
    barrier,
    { op: "leaseLoss" },
    { ms: 30_000, op: "advance" },
    context,
    barrier,
    close,
    barrier,
  ],
};

type ShipFault = Extract<Step, { op: "fault" }>["kind"];

const submitFault = (kind: ShipFault): Script => ({
  steps: [
    activate,
    caller,
    barrier,
    { kind, op: "fault", session: lead },
    submitShip,
    barrier,
    reload,
    {
      ...context,
      payload: { agent: "build", system: [], tools: {} },
      session: lead,
    },
    barrier,
    close,
    barrier,
  ],
});

const faults: readonly ShipFault[] = [
  "intent",
  "refuse",
  "lost",
  "uncertain",
  "ack",
  "crash",
];

const dispatchStart = {
  name: "tool.execute.before",
  op: "hook",
  payload: {
    agent: liaison,
    id: "audit",
    input: {
      agent: auditor,
      description: "Review arithmetic",
      prompt: "Check the changed arithmetic.",
    },
    tool: "subagent",
  },
  session: owner,
} as const;

const dispatchReturn = {
  name: "tool.execute.after",
  op: "hook",
  payload: {
    id: "audit",
    result: {
      content: `<subagent sessionID="${child}" state="running">`,
      metadata: { metadata: { sessionID: child, status: "running" } },
    },
    status: "completed",
    tool: "subagent",
  },
  session: owner,
} as const;

const dispatchSession = {
  agent: auditor,
  notification: "emit",
  op: "sessionCreate",
  parent: owner,
  session: child,
  titleFromCall: "audit",
} as const;

const userInput = {
  message: "msg_000000000001OracleInput001",
  notification: "emit",
  op: "inboxEnqueue",
  session: child,
  text: "Check whether zero is handled.",
} as const;

const replacementInput = {
  ...userInput,
  message: "msg_000000000002OracleInput002",
  text: "Instead, check the integer division contract.",
} as const;

const childContext = {
  ...context,
  payload: { ...context.payload, agent: auditor },
  session: child,
} as const;

export const competingReloadScripts: readonly Script[] = (
  [
    ["sessionHistory", "permissionAssert"],
    ["sessionHistory", "permissionAsserted"],
    ["sessionGet", "permissionAsserted"],
  ] as const
).map(([read, permission]) => ({
  steps: [
    activate,
    reviewer,
    sealLocal,
    barrier,
    dispatchStart,
    dispatchSession,
    dispatchReturn,
    barrier,
    userInput,
    {
      action: "deliver",
      message: userInput.message,
      notification: "emit",
      op: "inboxSettle",
      session: child,
    },
    {
      notification: "miss",
      op: "execution",
      outcome: "started",
      session: child,
    },
    {
      notification: "miss",
      op: "execution",
      outcome: "succeeded",
      session: child,
    },
    barrier,
    // Hold the in-door history or record reread after the two preliminary reads of that kind.
    {
      after: 2,
      op: "hold",
      point: { kind: read, session: child },
      slot: "reread",
    },
    reload,
    { op: "entered", slot: "reread" },
    childContext,
    {
      op: "hold",
      point: { kind: permission, session: child },
      slot: "permission",
    },
    {
      agent: auditor,
      input: { file: "src/a.ts", seal },
      name: "directorate_diff",
      op: "tool",
      session: child,
      task: "diff",
    },
    { op: "entered", slot: "permission" },
    { op: "release", slot: "reread" },
    barrier,
    { op: "release", slot: "permission" },
    { op: "join", task: "diff" },
    barrier,
    close,
    barrier,
  ],
}));

const probes = [
  heldSubmit,
  recheckOverdue,
  takeover,
  leaseLoss,
  ...faults.map(submitFault),
  ...competingReloadScripts,
];

export const sensitivitySeed = 41_041;

export const sensitivityCount = 1 + probes.length + 5;

type Execution = Extract<Step, { op: "execution" }>;

const isHostEnd = HostStepSchema.isAnyOf(["HostEnd"]);

const isInboxMove = HostStepSchema.isAnyOf(["InboxMove"]);

const dispatchSchedule = (scenario: Scenario) => {
  const steps = liveSteps(scenario);
  const end = steps.filter(isHostEnd).find((step) => step.ending !== "idle");

  if (!end || end.ending === "idle") {
    return;
  }

  const move = steps
    .filter(isInboxMove)
    .find((step) => step.item === "followUp" && step.action !== "Enqueue");

  return {
    ending: {
      notification: end.told ? "emit" : "miss",
      op: "execution",
      outcome: end.ending,
      session: child,
    } satisfies Execution,
    move,
  };
};

const shipContext = {
  ...context,
  payload: { agent: "build", system: [], tools: {} },
  session: lead,
} as const;

const shipStarted: Execution = {
  notification: "miss",
  op: "execution",
  outcome: "started",
  session: lead,
};

const shipSettle = {
  action: "deliver",
  message: "$latest",
  notification: "emit",
  op: "inboxSettle",
  session: lead,
} as const;

const shipEnd = (
  outcome: Execution["outcome"],
  notification: Execution["notification"] = "emit"
): Execution => ({ notification, op: "execution", outcome, session: lead });

const shipOps = new Map<Command, readonly Step[]>([
  ["deliver", [shipSettle, shipStarted]],
  [
    "deliver-again",
    [shipSettle, { ...shipSettle, notification: "repeat" }, shipStarted],
  ],
  ["deliver-missed", [{ ...shipSettle, notification: "miss" }, shipStarted]],
  ["edit", [{ op: "edit", path: "src/b.ts", text: "export const b = 3\n" }]],
  ["fail", [shipEnd("failed")]],
  ["interrupt", [shipEnd("interrupted")]],
  ["reload", [barrier, reload]],
  ["render", [shipContext]],
  ["resume", [submitShip, barrier]],
  ["succeed", [shipEnd("succeeded")]],
  ["succeed-again", [shipEnd("succeeded"), shipEnd("succeeded", "repeat")]],
  ["succeed-missed", [shipEnd("succeeded", "miss")]],
]);

// The black-box world has a kickoff, not the property suite's pre-filed fix. Select a turn
// that can drive that inbox without assuming a prior automatic continuation or a prepared Ship record.
const shipSchedule = (turns: readonly Turn[]): readonly Step[] | undefined => {
  for (const turn of turns) {
    const commands = expand(turn);

    if (
      turn.resume &&
      turn.perturb !== "end-skip" &&
      commands.every((step) => shipOps.has(step)) &&
      commands.some(
        (step) =>
          step === "deliver" ||
          step === "deliver-again" ||
          step === "deliver-missed"
      )
    ) {
      return commands.flatMap((step) => shipOps.get(step) ?? []);
    }
  }
};

const variant = (
  index: number,
  { ending, move }: NonNullable<ReturnType<typeof dispatchSchedule>>,
  ship: readonly Step[]
): Script => {
  const pick = (bit: number) => Math.floor(index / 2 ** bit) % 2 === 1;
  const path = pick(0) ? "src/a.ts" : "src/b.ts";

  const edit = {
    op: "edit",
    path,
    text: pick(1)
      ? "export const ratio = (x: number, y: number) => y === 0 ? 0 : x / y\n"
      : "export const ratio = (x: number, y: number) => x / y\n",
  } as const;

  const read = {
    agent: pick(4) ? liaison : auditor,
    input: { path, seal, side: pick(3) ? "new" : "old" },
    name: "directorate_read",
    op: "tool",
    session: pick(4) ? owner : child,
  } as const;

  const deliver = move ? move.action !== "Cancel" : pick(7);

  return {
    steps: [
      activate,
      caller,
      ...ship,
      barrier,
      reviewer,
      ...(pick(2) ? [edit, sealLocal] : [sealLocal, edit]),
      barrier,
      dispatchStart,
      dispatchSession,
      dispatchReturn,
      barrier,
      userInput,
      {
        action: deliver ? "deliver" : "cancel",
        message: userInput.message,
        notification: !move || move.told ? "emit" : "miss",
        op: "inboxSettle",
        session: child,
      },
      ...(deliver
        ? []
        : [
            replacementInput,
            {
              action: "deliver",
              message: replacementInput.message,
              notification: "emit",
              op: "inboxSettle",
              session: child,
            } as const,
          ]),
      {
        notification: "miss",
        op: "execution",
        outcome: "started",
        session: child,
      },
      ...(pick(6) ? [context, read] : [read, context]),
      {
        ...look,
        input: {
          fixed: true,
          paths: [path],
          pattern: "export const ratio",
          seal,
        },
        name: "directorate_grep",
      },
      {
        ...read,
        input: { seal },
        name: pick(5) ? "directorate_coverage" : "directorate_ledger_list",
      },
      ending,
      ...(pick(8) && ending.notification === "emit"
        ? [{ ...ending, notification: "repeat" } as const]
        : []),
      barrier,
      ...(pick(9) ? [reload, barrier] : []),
      childContext,
      { ...read, input: { file: path, seal }, name: "directorate_diff" },
      ...(pick(10)
        ? [
            {
              notification: "emit",
              op: "sessionDelete",
              session: child,
            } as const,
          ]
        : []),
      barrier,
      close,
      barrier,
    ],
  };
};

const variants = 2 ** 11;

const pairedRecipes = Arbitrary.all({ dispatch: scenarios, ship: shipTurns });

export const generateCorpus = (
  seed: number,
  count: number
): readonly Script[] => {
  if (
    !Number.isSafeInteger(seed) ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > 2000
  ) {
    throw new RangeError(
      "Expected a safe integer seed and a script count from 1 to 2000"
    );
  }

  const digest = createHash("sha256").update(String(seed)).digest();
  const start = digest.readUInt16BE(0) % variants;
  // An odd stride visits every variant exactly once before wrapping a power-of-two pool.
  const stride = 2 * (digest.readUInt16BE(2) % (variants / 2)) + 1;
  const scripts = [filingReplayScript, ...probes].slice(0, count);
  const hashes = new Set(scripts.map(hashScript));
  const needed = count - scripts.length;

  if (!needed) {
    return scripts;
  }

  const recipes = Effect.runSync(
    Arbitrary.sampleEffect(pairedRecipes, {
      count: 4 * needed,
      seed,
      size: MAX_AFTER,
    })
  );

  for (const [offset, recipe] of recipes.entries()) {
    const dispatch = dispatchSchedule(recipe.dispatch);
    const ship = shipSchedule(recipe.ship);

    if (!dispatch || !ship) {
      continue;
    }

    const script = variant(
      (start + offset * stride) % variants,
      dispatch,
      ship
    );

    const hash = hashScript(script);

    if (hashes.has(hash)) {
      continue;
    }

    hashes.add(hash);
    scripts.push(script);

    if (scripts.length === count) {
      return scripts;
    }
  }

  throw new Error(
    `Seed ${seed} yielded ${scripts.length} distinct executable scripts; requested ${count}`
  );
};
