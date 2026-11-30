import { createHash } from "node:crypto";

import type { Script, Step } from "./script.ts";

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

const probes = [
  heldSubmit,
  recheckOverdue,
  takeover,
  leaseLoss,
  ...faults.map(submitFault),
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

const variant = (index: number): Script => {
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

  const ending = {
    notification: pick(9) ? "emit" : "miss",
    op: "execution",
    outcome: pick(7) ? "succeeded" : "failed",
    session: child,
  } as const;

  return {
    steps: [
      activate,
      reviewer,
      ...(pick(2) ? [edit, sealLocal] : [sealLocal, edit]),
      barrier,
      dispatchStart,
      dispatchSession,
      dispatchReturn,
      barrier,
      userInput,
      {
        action: pick(8) ? "deliver" : "cancel",
        message: userInput.message,
        notification: "emit",
        op: "inboxSettle",
        session: child,
      },
      ...(pick(8)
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
      ...(pick(10) ? [{ ...ending, notification: "repeat" } as const] : []),
      barrier,
      ...(pick(11) ? [reload] : []),
      {
        ...context,
        payload: { ...context.payload, agent: auditor },
        session: child,
      },
      { ...read, input: { file: path, seal }, name: "directorate_diff" },
      ...(pick(12)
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

const variants = 2 ** 13;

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
  const fixed = [filingReplayScript, ...probes].slice(0, count);

  return [
    ...fixed,
    ...Array.from({ length: count - fixed.length }, (_, offset) =>
      variant((start + offset * stride) % variants)
    ),
  ];
};
