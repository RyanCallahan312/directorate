import { afterEach, test } from "bun:test";
// Dispatch settlement as a behavioral specification: generated host traces drive the real subagent hooks, session-event
// consumer and plugin reloads. Every saved run is checked against a model that knows only which
// evidence belongs to which call. Two calls share child session A (a fresh launch, then a follow-up); a third runs alone
// in session B.
import assert from "node:assert/strict";

import {
  Data,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Match,
  Option,
} from "effect";
import { TestClock } from "effect/testing";

import { settleFromHost } from "../src/dispatch/reconcile.ts";
import { Ledger } from "../src/ledger/entry.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { openReview } from "../src/seal/seal.ts";
import {
  CallNameSchema,
  CreatedStep,
  DeliverStep,
  EndStep,
  EnqueueStep,
  HostStepSchema,
  hostStepsOf,
  InboxMove,
  LaunchStep,
  LookStep,
  MAX_AFTER,
  MissedStep,
  ResumeStep,
  ReturnedStep,
  scenarios,
  TickStep,
  TraceStepSchema,
  TurnStep,
} from "./blackbox/dispatch-scenarios.ts";
import type {
  EndingSchema,
  Generated,
  HostEnd,
  HostStep,
  InboxAction,
  ItemNameSchema,
  ReturnSchema,
  Scenario,
  SessionNameSchema,
  TraceStep,
} from "./blackbox/dispatch-scenarios.ts";
import {
  finish,
  loadPlugin,
  makeHost,
  newSession,
  now,
  start,
} from "./dispatch-property-support.ts";
import type {
  FakeHost,
  Outcome,
  PluginInstance,
} from "./dispatch-property-support.ts";
import { bareSeal } from "./fixtures.ts";
import { runPromise, testSignal, verifyLogs } from "./logs.ts";
import { memoryFileSystemLayer } from "./memory-fs.ts";
import { check } from "./property.ts";

let pendingProperty: Promise<void> | undefined;

afterEach(async () => {
  if (pendingProperty) {
    // On timeout Node starts teardown before the interrupted Effect's scopes finish closing.
    await Promise.allSettled([pendingProperty]);
    pendingProperty = undefined;
  }

  await verifyLogs();
});

// ---------- the world ----------

const LEAD = SessionIdSchema.make("ses_lead");
const SEAL = SealIdSchema.make("directorate-20260101000000-aaaaaa");
const SESSION = { A: "ses_a", B: "ses_b" } as const;
const ITEM = { followUp: "msg_followup", foreign: "msg_foreign" } as const;
const STARTED = Date.parse("2026-01-01T00:00:00.000Z");

const openEmptyReview = openReview(
  SEAL,
  Effect.succeed({
    ledger: Ledger.make({ entries: [], notes: [] }),
    out: undefined,
    seal: bareSeal({
      budgetMinutes: 60,
      createdAt: DateTime.makeUnsafe(STARTED),
      deadline: DateTime.makeUnsafe(STARTED + 60 * 60_000),
      id: SEAL,
      ownerSession: LEAD,
    }),
  })
);

type CallName = typeof CallNameSchema.Type;

type SessionName = typeof SessionNameSchema.Type;

type ItemName = typeof ItemNameSchema.Type;

const CALL_NAMES = CallNameSchema.literals;

/** Each call's child session, and whether it continues that session (a follow-up) or starts it. */
const CALLS = {
  c1: {
    followUp: false,
    prompt: "lens: correctness\nquestion: q1",
    session: "A",
  },
  c2: { followUp: true, prompt: "question: q2", session: "A" },
  c3: {
    followUp: false,
    prompt: "lens: correctness\nquestion: q3",
    session: "B",
  },
} as const satisfies Record<
  CallName,
  { followUp: boolean; prompt: string; session: SessionName }
>;

/** The call that starts each session. */
const FRESH = { A: "c1", B: "c3" } as const satisfies Record<
  SessionName,
  CallName
>;

/** A saved run as the settlement model compares it. */
interface Row {
  readonly delivered: boolean;
  readonly inbox: string | undefined;
  readonly session: string | undefined;
  readonly status: string;
}

type Rows = ReadonlyMap<CallName, Row>;

const show = (row: Row | undefined) =>
  row
    ? [
        row.status,
        row.session && `@${row.session}`,
        row.inbox && `inbox=${row.inbox}`,
        row.delivered && "delivered",
      ]
        .filter(Boolean)
        .join(" ")
    : "absent";

const isOutstanding = (row: Row | undefined) =>
  row !== undefined && (row.status === "launching" || row.status === "running");

const isTerminal = (row: Row | undefined) =>
  row !== undefined && (row.status === "completed" || row.status === "failed");

const withStatus = (row: Row, status: string): Row => ({ ...row, status });

/** How a turn's host outcome settles a run. */
const settledAs = (outcome: Outcome | undefined) =>
  outcome === "succeeded" ? "completed" : "failed";

const endingOutcome = (ending: typeof EndingSchema.Type): Outcome =>
  ending === "idle" ? "succeeded" : ending;

/** Where an inbox item is, as the host sees it. */
type ItemState = "absent" | "queued" | "delivered" | "cancelled";

/**
 * The model: only which evidence belongs to which call. When each call started, when it last became outstanding, and
 * whether the plugin heard that the follow-up's own prompt was queued and delivered.
 */
interface Model {
  deliveredKnown: boolean;
  enqueuedKnown: boolean;
  followUpText: string | undefined;
  readonly items: Map<ItemName, ItemState>;
  readonly launched: Map<CallName, number>;
  moment: number;
  readonly returned: Set<CallName>;
  readonly titles: Map<CallName, string>;
  readonly trace: string[];
}

/** A saved run that is not what the evidence allows, at a numbered step of the trace. */
class Violation extends Data.TaggedError("DispatchViolation")<{
  readonly actual: string;
  readonly call: string;
  readonly expected: readonly string[];
  readonly step: string;
  readonly trace: readonly string[];
}> {
  override get message() {
    return [
      `at ${this.step}, run ${this.call}: expected ${this.expected.join(" or ")}, saved ${this.actual}`,
      "trace:",
      ...this.trace.map((line) => `  ${line}`),
    ].join("\n");
  }
}

/** Calls whose run a step may change, and to what: anything not named stays as it was. */
type Expectation = Partial<Record<CallName, readonly (Row | undefined)[]>>;

const describe = (step: TraceStep | HostStep) => JSON.stringify(step);

// ---------- the model: live steps ----------

/** Failure wins; an outcome already recorded is never undone by a background "running". */
const returnedStatus = (
  outcome: typeof ReturnSchema.Type,
  row: Row
): string => {
  if (outcome === "failed" || outcome === "error") {
    return "failed";
  }

  return isTerminal(row) ? row.status : outcome;
};

/** A tool return is its own call's evidence; an error before the launch ran withdraws it. */
const expectReturned = (
  { call, outcome }: typeof ReturnedStep.Type,
  pre: Rows
): Expectation => {
  const row = pre.get(call);

  if (!row) {
    return {};
  }

  if (outcome === "error" && row.status === "launching") {
    return { [call]: [undefined] };
  }

  return {
    [call]: [
      {
        ...row,
        session: SESSION[CALLS[call].session],
        status: returnedStatus(outcome, row),
      },
    ],
  };
};

/**
 * Only the follow-up's own inbox item names it: queuing it records the item, and once queued (and not yet delivered),
 * its delivery runs the follow-up and its cancellation fails it.
 */
const expectInbox = (
  { action, item, told }: typeof InboxMove.Type,
  pre: Rows,
  model: Model
): Expectation => {
  const row = pre.get("c2");

  if (!told || item !== "followUp" || !row || model.deliveredKnown) {
    return {};
  }

  if (action === "Enqueue") {
    return model.enqueuedKnown
      ? {}
      : { c2: [{ ...row, inbox: ITEM.followUp }] };
  }

  if (!model.enqueuedKnown || !isOutstanding(row)) {
    return {};
  }

  return {
    c2: [
      action === "Deliver"
        ? { ...row, delivered: true, status: "running" }
        : withStatus(row, "failed"),
    ],
  };
};

/**
 * A fresh run owns every execution end since it started; a follow-up owns only an execution's end after the plugin
 * heard its own prompt delivered, and never a bare idle.
 */
const ownsEnd = (
  call: CallName,
  ending: typeof EndingSchema.Type,
  model: Model,
  at: number
) => {
  const started = model.launched.get(call);

  if (started === undefined) {
    return false;
  }

  return CALLS[call].followUp
    ? ending !== "idle" && model.deliveredKnown
    : started <= at;
};

/** An end settles every outstanding run it belongs to; a later failure may fail the session's latest completed run. */
const expectEnd = (
  { ending, session, told }: typeof HostEnd.Type,
  pre: Rows,
  model: Model,
  at: number
) => {
  const status = settledAs(endingOutcome(ending));
  const expectation: Expectation = {};

  for (const call of CALL_NAMES) {
    const row = pre.get(call);

    if (
      !told ||
      !row ||
      row.session !== SESSION[session] ||
      !ownsEnd(call, ending, model, at)
    ) {
      continue;
    }

    if (isOutstanding(row)) {
      expectation[call] = [withStatus(row, status)];
    } else if (row.status === "completed" && status === "failed") {
      expectation[call] = [row, withStatus(row, "failed")];
    }
  }

  return expectation;
};

/** New work in a session belongs to its latest run, which runs again if it had completed. */
const expectResume = (
  { session }: typeof ResumeStep.Type,
  pre: Rows
): Expectation => {
  const latest = CALL_NAMES.findLast(
    (call) => pre.get(call)?.session === SESSION[session]
  );

  const row = latest && pre.get(latest);

  return latest && row?.status === "completed"
    ? { [latest]: [row, withStatus(row, "running")] }
    : {};
};

/**
 * A look at the host settles a running fresh run alone in its session once the host records an execution of it,
 * started since the run, ended strictly later as succeeded or failed; it never settles a follow-up or a shared session.
 */
const expectLook = (pre: Rows, model: Model, host: FakeHost): Expectation => {
  const expectation: Expectation = {};

  for (const call of CALL_NAMES) {
    const row = pre.get(call);
    const started = model.launched.get(call);

    if (
      row?.status !== "running" ||
      row.session === undefined ||
      started === undefined ||
      CALLS[call].followUp ||
      CALL_NAMES.some(
        (other) => other !== call && pre.get(other)?.session === row.session
      )
    ) {
      continue;
    }

    const { busy, idle, outcome, parent } = host.record(row.session);

    if (
      busy !== undefined &&
      idle !== undefined &&
      busy < idle &&
      started <= busy &&
      parent === LEAD &&
      (outcome === "succeeded" || outcome === "failed")
    ) {
      expectation[call] = [withStatus(row, settledAs(outcome))];
    }
  }

  return expectation;
};

/** What a live step may do to each run, given the saved runs before it and the evidence the plugin has heard. */
const expectLive = (
  cmd: HostStep,
  pre: Rows,
  model: Model,
  at: number,
  host: FakeHost
) =>
  HostStepSchema.match(cmd, {
    HostEnd: (end) => expectEnd(end, pre, model, at),
    Look: () => expectLook(pre, model, host),
    InboxMove: (move) => expectInbox(move, pre, model),
    Resume: (resume) => expectResume(resume, pre),
    Returned: (returned) => expectReturned(returned, pre),
    Tick: (): Expectation => ({}),
  });

// ---------- running a trace ----------

const rowsOf = (plugin: PluginInstance) =>
  plugin.load(SEAL).pipe(
    Effect.map((seal) => {
      const rows = new Map<CallName, Row>();

      for (const child of seal.children) {
        const call = CALL_NAMES.find((name) => name === child.call);

        if (call !== undefined) {
          rows.set(call, {
            delivered: child.followUp?.delivered === true,
            inbox: child.followUp?.inbox,
            session: child.session,
            status: child.status,
          });
        }
      }

      return rows;
    })
  );

const same = (a: Row | undefined, b: Row | undefined) =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.status === b.status &&
    a.session === b.session &&
    a.inbox === b.inbox &&
    a.delivered === b.delivered);

/** Reads the saved runs at an acknowledgment and keeps that checked snapshot as the next step's baseline. */
const judge = Effect.fnUntraced(function* judged(
  world: World,
  step: string,
  expectation: Expectation
) {
  const { model, rows: pre } = world;
  const post = yield* world.readRows;

  for (const call of CALL_NAMES) {
    const before = pre.get(call);
    const allowed = expectation[call];
    const actual = post.get(call);

    if (!(allowed?.some((row) => same(row, actual)) ?? same(before, actual))) {
      return yield* new Violation({
        actual: show(actual),
        call,
        expected: (allowed ?? [before]).map(show),
        step,
        trace: [...model.trace],
      });
    }
  }

  world.rows = post;
});

interface World {
  readonly host: FakeHost;
  readonly model: Model;
  plugin: PluginInstance;
  readRows: ReturnType<typeof rowsOf>;
  rows: Rows;
  readonly stateDir: string;
}

const sessionRecord = (world: World, name: SessionName) =>
  world.host.record(SESSION[name]);

/** The Liaison's subagent call: a fresh launch, or a follow-up to session A. Keeps the title and prompt it sent on. */
const launch = Effect.fnUntraced(function* launched(
  world: World,
  call: CallName
) {
  const { followUp, prompt } = CALLS[call];

  const event = {
    agent: "directorate_liaison",
    id: call,
    input: {
      agent: "directorate_auditor",
      description: "probe",
      prompt,
      ...(followUp && { sessionID: SESSION.A }),
    },
    sessionID: LEAD,
    tool: "subagent",
  };

  world.model.launched.set(call, yield* now);
  yield* world.host.hook("execute.before", event);

  if (followUp) {
    world.model.followUpText = event.input.prompt;
  } else {
    world.model.titles.set(call, event.input.description);
  }
});

const itemText = (world: World, item: ItemName) => {
  const text = world.model.followUpText ?? "";

  // Marked like a follow-up, yet no call's prompt.
  return item === "followUp" ? text : `${text}\n(edited)`;
};

const END_EVENTS = {
  failed: [
    "session.execution.failed",
    { error: { message: "execution failed" } },
  ],
  idle: ["session.idle", {}],
  interrupted: ["session.execution.interrupted", { reason: "user" }],
  succeeded: ["session.execution.succeeded", {}],
} as const;

/** Where each inbox action moves an item from and to, and the event that says so. */
const MOVES = {
  Cancel: { event: "session.inbox.cancelled", from: "queued", to: "cancelled" },
  Deliver: {
    event: "session.inbox.delivered",
    from: "queued",
    to: "delivered",
  },
  Enqueue: { event: "session.inbox.enqueued", from: "absent", to: "queued" },
} as const satisfies Record<
  InboxAction,
  { event: string; from: ItemState; to: ItemState }
>;

const applyReturned = Effect.fnUntraced(function* returned(
  world: World,
  { call, outcome }: typeof ReturnedStep.Type
) {
  const { host, model } = world;

  if (!model.launched.has(call) || model.returned.has(call)) {
    return false;
  }

  model.returned.add(call);
  const sessionID = SESSION[CALLS[call].session];

  yield* host.hook(
    "execute.after",
    outcome === "error"
      ? {
          error: { message: "subagent failed" },
          id: call,
          sessionID: LEAD,
          status: "error",
          tool: "subagent",
        }
      : {
          id: call,
          result: {
            content: `<subagent sessionID="${sessionID}" state="${outcome}">`,
            metadata: { metadata: { sessionID, status: outcome } },
          },
          sessionID: LEAD,
          status: "completed",
          tool: "subagent",
        }
  );

  return true;
});

/** The first move takes the item on; a told repeat is a duplicate of the event; anything else does not apply. */
const applyInbox = Effect.fnUntraced(function* inbox(
  world: World,
  move: typeof InboxMove.Type
) {
  const { host, model } = world;

  if (model.followUpText === undefined) {
    return false;
  }

  const state = model.items.get(move.item) ?? "absent";
  const { event, from, to } = MOVES[move.action];

  if (state !== from && !(state === to && move.told)) {
    return false;
  }

  const inboxID = ITEM[move.item];
  const text = itemText(world, move.item);

  if (state === from) {
    model.items.set(move.item, to);
  }

  if (state === from && move.action === "Deliver") {
    const at = yield* now;
    start(sessionRecord(world, "A"), at, {
      at,
      id: inboxID,
      kind: "input",
      text,
    });
  }

  if (move.told) {
    yield* host.emit(
      event,
      move.action === "Enqueue"
        ? {
            inboxID,
            item: { payload: { text }, type: "user" },
            sessionID: SESSION.A,
          }
        : { inboxID, sessionID: SESSION.A }
    );
  }

  return true;
});

const applyEnd = Effect.fnUntraced(function* ended(
  world: World,
  end: typeof HostEnd.Type
) {
  // An end may share the millisecond of its start; the host stamps it after the previous end all the same.
  finish(
    sessionRecord(world, end.session),
    yield* now,
    endingOutcome(end.ending),
    `msg_turn_${world.model.moment}`
  );

  if (end.told) {
    const [type, data] = END_EVENTS[end.ending];
    yield* world.host.emit(type, {
      ...data,
      sessionID: SESSION[end.session],
    });
  }

  return true;
});

const applyResume = Effect.fnUntraced(function* resumed(
  world: World,
  { session }: typeof ResumeStep.Type
) {
  const at = yield* now;

  // The step that calls the tool is the resumed execution's first message.
  start(sessionRecord(world, session), at, {
    at,
    id: `msg_step_${world.model.moment}`,
    kind: "step",
  });

  yield* world.host.hook("execute.before", {
    agent: "directorate_auditor",
    id: `read_${world.model.moment}`,
    input: {},
    sessionID: SESSION[session],
    tool: "directorate_read",
  });

  return true;
});

const tick = TestClock.adjust("1 millis").pipe(Effect.as(true));

/** The look directorate_wait and directorate_report take at the host before they go on. */
const applyLook = Effect.fnUntraced(function* look(world: World) {
  const seal = yield* world.plugin.load(SEAL);

  yield* settleFromHost(seal).pipe(world.plugin.provide);

  return true;
});

/** Applies a live step to the host and the plugin; false if it does not apply in this state (then nothing happens). */
const applyLive = (world: World, cmd: HostStep) =>
  HostStepSchema.match(cmd, {
    HostEnd: (end) => applyEnd(world, end),
    Look: () => applyLook(world),
    InboxMove: (move) => applyInbox(world, move),
    Resume: (resume) => applyResume(world, resume),
    Returned: (returned) => applyReturned(world, returned),
    Tick: () => tick,
  });

/** What the plugin heard about the follow-up's own prompt, now that the step was applied and checked. */
const noteHeard = (model: Model, cmd: HostStep, pre: Rows) =>
  Match.value(cmd).pipe(
    Match.tag("InboxMove", ({ action, item, told }) => {
      if (!told || item !== "followUp") {
        return;
      }

      if (action === "Enqueue" && pre.has("c2")) {
        model.enqueuedKnown = true;
      }

      if (
        action === "Deliver" &&
        model.enqueuedKnown &&
        !model.deliveredKnown &&
        isOutstanding(pre.get("c2"))
      ) {
        model.deliveredKnown = true;
      }
    }),
    Match.orElse(() => {})
  );

/** Runs one live step: applies it, then checks every saved run against what its evidence allows. */
const liveStep = Effect.fnUntraced(function* step(
  world: World,
  cmd: HostStep,
  label: string
) {
  const { model, rows: pre } = world;
  const expectation = expectLive(cmd, pre, model, yield* now, world.host);

  if (!(yield* applyLive(world, cmd))) {
    model.trace.push(`${label} ${describe(cmd)} (does not apply: skipped)`);

    return;
  }

  model.trace.push(`${label} ${describe(cmd)}`);

  yield* judge(world, label, expectation);
  noteHeard(model, cmd, pre);
});

/** Deliver or Cancel of an item never queued queues it first, as its own checked step. */
const queuedFirst = (world: World, cmd: HostStep) =>
  Match.value(cmd).pipe(
    Match.tag("InboxMove", (move) =>
      move.action !== "Enqueue" &&
      world.model.followUpText !== undefined &&
      (world.model.items.get(move.item) ?? "absent") === "absent"
        ? Option.some(InboxMove.make({ ...move, action: "Enqueue" }))
        : Option.none()
    ),
    Match.orElse(() => Option.none())
  );

const hostStep = (world: World, generated: Generated, label: string) =>
  Effect.forEach(
    hostStepsOf(generated),
    (cmd, i) =>
      Effect.gen(function* hosted() {
        const first = queuedFirst(world, cmd);

        if (i > 0) {
          world.model.moment += 1;
        }

        if (Option.isSome(first)) {
          yield* liveStep(world, first.value, `${label} (queued first)`);
          world.model.moment += 1;
        }

        yield* liveStep(world, cmd, label);
      }),
    { discard: true }
  );

/** Launches and claims are checked like every other step: they create or link only their own call's run. */
const setupStep = Effect.fnUntraced(function* setup(
  world: World,
  step: typeof LaunchStep.Type | typeof CreatedStep.Type,
  label: string
) {
  const { model, rows: pre } = world;
  const expectation: Expectation = {};

  yield* Match.value(step).pipe(
    Match.tag("Launch", ({ call }) => {
      expectation[call] = [
        {
          delivered: false,
          inbox: undefined,
          session: CALLS[call].followUp ? SESSION.A : undefined,
          status: "launching",
        },
      ];

      return launch(world, call);
    }),
    Match.tag("Created", ({ session }) => {
      const call = FRESH[session];
      const row = pre.get(call);

      if (row?.status === "launching" && !row.session) {
        expectation[call] = [
          { ...row, session: SESSION[session], status: "running" },
        ];
      }

      return world.host.emit("session.created", {
        agent: "directorate_auditor",
        parentID: LEAD,
        sessionID: SESSION[session],
        title: model.titles.get(call) ?? "",
      });
    }),
    Match.exhaustive
  );

  model.trace.push(`${label} ${describe(step)}`);
  yield* judge(world, label, expectation);
});

/** A plugin reload changes no saved run; the new instance must still route what follows. */
const reloadStep = Effect.fnUntraced(function* reload(
  world: World,
  label: string
) {
  yield* world.plugin.close;
  world.plugin = yield* loadPlugin(world.host, world.stateDir);
  world.readRows = rowsOf(world.plugin);
  world.model.trace.push(`${label} Reload`);
  yield* judge(world, label, {});
});

const runStep = (world: World, step: TraceStep, label: string) =>
  Effect.suspend(() => {
    world.model.moment += 1;

    const live = (generated: Generated) => hostStep(world, generated, label);

    return TraceStepSchema.match(step, {
      Cancel: live,
      Created: (created) => setupStep(world, created, label),
      Deliver: live,
      End: live,
      Enqueue: live,
      Foreign: live,
      Launch: (launched) => setupStep(world, launched, label),
      Look: live,
      Missed: live,
      Recover: ({ during }) =>
        Effect.forEach(
          during,
          (command, index) =>
            Effect.suspend(() => {
              world.model.moment += 1;

              return hostStep(world, command, `${label}.${index + 1}`);
            }),
          { discard: true }
        ),
      Reload: () => reloadStep(world, label),
      Resume: live,
      Returned: live,
      Tick: live,
      Turn: live,
    });
  });

/** The setup every trace starts from: c1 launched and linked in session A, c3 in session B. */
const SETUP = [
  LaunchStep.make({ call: "c1" }),
  CreatedStep.make({ session: "A" }),
  LaunchStep.make({ call: "c3" }),
  CreatedStep.make({ session: "B" }),
];

const launchFollowUp = LaunchStep.make({ call: "c2" });
const traceLayer = Layer.merge(TestClock.layer(), memoryFileSystemLayer);

/** A fresh host whose child sessions A and B are the Liaison's, and a review it owns with no runs yet. */
const freshWorld = Effect.gen(function* freshWorld() {
  yield* TestClock.setTime(STARTED);
  const fs = yield* FileSystem.FileSystem;

  const stateDir = yield* fs.makeTempDirectoryScoped({
    prefix: "directorate-dispatch-property-",
  });

  const host = yield* makeHost;
  host.sessions.set(LEAD, newSession("directorate_liaison"));

  for (const session of Object.values(SESSION)) {
    host.sessions.set(session, newSession("directorate_auditor", LEAD));
  }

  const plugin = yield* loadPlugin(host, stateDir);

  yield* openEmptyReview.pipe(plugin.provide);

  yield* plugin.record(LEAD, SEAL);

  // Reuse the read effect, which still loads the saved seal at every judgment.
  const readRows = rowsOf(plugin);

  const world: World = {
    host,
    model: {
      deliveredKnown: false,
      enqueuedKnown: false,
      followUpText: undefined,
      items: new Map(),
      launched: new Map(),
      moment: 0,
      returned: new Set(),
      titles: new Map(),
      trace: [],
    },
    plugin,
    readRows,
    rows: yield* readRows,
    stateDir,
  };

  return world;
});

/**
 * Runs a scenario on a fresh host, state directory, clock, and plugin: setup, `before`, the follow-up to session A, then
 * `after`, checking every saved run after each step.
 */
const runScenario = (scenario: Scenario) =>
  Effect.gen(function* scenarioRun() {
    const world = yield* freshWorld;

    const steps: readonly TraceStep[] = [
      ...SETUP,
      ...scenario.before,
      launchFollowUp,
      ...scenario.after,
    ];

    for (const [i, step] of steps.entries()) {
      yield* runStep(world, step, `#${i + 1}`);
    }

    yield* judge(world, "scenario complete", {});
    yield* world.plugin.close;

    return { rows: world.rows };
  }).pipe(Effect.scoped, Effect.provide(traceLayer));

// ---------- the specification ----------

const SEED = process.env["DIRECTORATE_DISPATCH_SEED"] ?? 20_261_127;
const RUNS = 600;

const parseShard = () => {
  const raw = process.env["DIRECTORATE_DISPATCH_SHARD"];

  if (raw === undefined) {
    return;
  }

  const match = /^(?<part>\d+)\/(?<total>\d+)$/u.exec(raw);

  if (match?.groups === undefined) {
    throw new Error(`invalid DIRECTORATE_DISPATCH_SHARD: ${raw}`);
  }

  const part = Number(match.groups["part"]);
  const total = Number(match.groups["total"]);

  if (
    !Number.isSafeInteger(part) ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    part < 0 ||
    part >= total
  ) {
    throw new Error(`invalid DIRECTORATE_DISPATCH_SHARD: ${raw}`);
  }

  return { part, total };
};

const dispatchShard = parseShard();

test(
  "generated traces: every saved run changes only with evidence that belongs to it, and settles once it has that evidence",
  { timeout: 120_000 },
  () => {
    const signal = testSignal();

    const runs =
      dispatchShard === undefined
        ? RUNS
        : Math.floor(RUNS / dispatchShard.total) +
          Number(dispatchShard.part < RUNS % dispatchShard.total);

    if (runs === 0) {
      return;
    }

    // Partition the run budget, leaving every evaluation (including shrinks) to the runner.
    const seed =
      dispatchShard === undefined || dispatchShard.total === 1
        ? SEED
        : JSON.stringify([SEED, dispatchShard.part, dispatchShard.total]);

    pendingProperty = runPromise(
      check(
        scenarios,
        (scenario) => runScenario(scenario).pipe(Effect.as(true)),
        { runs, seed, size: MAX_AFTER }
      ).pipe(Effect.asVoid),
      { signal }
    );

    return pendingProperty;
  }
);

const statuses = (rows: Rows) =>
  Object.fromEntries(CALL_NAMES.map((call) => [call, show(rows.get(call))]));

test("the in-memory filesystem rejects a second exclusive create without overwriting", () =>
  runPromise(
    Effect.gen(function* exclusiveCreate() {
      const fs = yield* FileSystem.FileSystem;
      const file = "/mem/claim";
      yield* fs.writeFileString(file, "original", { flag: "wx" });

      const failure = yield* Effect.flip(
        fs.writeFileString(file, "replacement", { flag: "wx" })
      );

      assert.match(failure.message, /^AlreadyExists:/u);
      assert.equal(yield* fs.readFileString(file), "original");
    }).pipe(Effect.provide(memoryFileSystemLayer))
  ));

test("the in-memory filesystem fails a missing-file read", () =>
  runPromise(
    Effect.gen(function* missingRead() {
      const fs = yield* FileSystem.FileSystem;
      const failure = yield* Effect.flip(fs.readFileString("/mem/missing"));

      assert.match(failure.message, /^NotFound:/u);
    }).pipe(Effect.provide(memoryFileSystemLayer))
  ));

test("a stale completion leaves a queued follow-up alone, even in the same millisecond; its own delivered execution settles it", () =>
  runPromise(
    Effect.gen(function* stale() {
      const queuedThenStale = [
        EnqueueStep.make({}),
        // The earlier run's execution ends while the follow-up waits in the inbox.
        EndStep.make({ ending: "succeeded", session: "A" }),
        ReturnedStep.make({ call: "c2", outcome: "running" }),
      ];

      const queued = yield* runScenario({
        after: queuedThenStale,
        before: [],
      });

      assert.deepEqual(statuses(queued.rows), {
        c1: "completed @ses_a",
        c2: "running @ses_a inbox=msg_followup",
        c3: "running @ses_b",
      });

      const delivered = yield* runScenario({
        after: [
          ...queuedThenStale,
          DeliverStep.make({}),
          EndStep.make({ ending: "succeeded", session: "A" }),
        ],
        before: [],
      });

      assert.deepEqual(statuses(delivered.rows), {
        c1: "completed @ses_a",
        c2: "completed @ses_a inbox=msg_followup delivered",
        c3: "running @ses_b",
      });
    })
  ));

test("one execution settles every input it drained: the run in progress and the follow-up delivered into it", () =>
  runPromise(
    Effect.gen(function* drained() {
      const { rows } = yield* runScenario({
        after: [
          EnqueueStep.make({}),
          DeliverStep.make({}),
          EndStep.make({ ending: "succeeded", session: "A" }),
        ],
        before: [],
      });

      assert.deepEqual(statuses(rows), {
        c1: "completed @ses_a",
        c2: "completed @ses_a inbox=msg_followup delivered",
        c3: "running @ses_b",
      });
    })
  ));

test("a look at the host settles a fresh run whose end the plugin missed, but never the follow-up sharing its session", () =>
  runPromise(
    Effect.gen(function* missedThenLooked() {
      // The child works a millisecond, and the plugin misses its end.
      const missedTurn = [
        ResumeStep.make({ session: "A" }),
        TickStep.make({}),
        MissedStep.make({
          step: EndStep.make({ ending: "succeeded", session: "A" }),
        }),
      ];

      // In one millisecond the host's record cannot tell an end from a start that follows it: no look settles it.
      const sameMillisecond = yield* runScenario({
        after: [],
        before: [
          TurnStep.make({ ending: "succeeded", session: "A", told: false }),
          LookStep.make({}),
        ],
      });

      assert.equal(statuses(sameMillisecond.rows)["c1"], "running @ses_a");

      const alone = yield* runScenario({
        after: [],
        before: [...missedTurn, LookStep.make({})],
      });

      assert.deepEqual(statuses(alone.rows), {
        c1: "completed @ses_a",
        c2: "launching @ses_a",
        c3: "running @ses_b",
      });

      const shared = yield* runScenario({
        after: [
          EnqueueStep.make({}),
          DeliverStep.make({}),
          ...missedTurn,
          LookStep.make({}),
        ],
        before: [],
      });

      assert.deepEqual(statuses(shared.rows), {
        c1: "running @ses_a",
        c2: "running @ses_a inbox=msg_followup delivered",
        c3: "running @ses_b",
      });
    })
  ));
