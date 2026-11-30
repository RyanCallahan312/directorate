// Dispatch settlement as a behavioral specification: generated host traces drive the real subagent hooks, session-event
// consumer, plugin reloads, and the recovery sweep, and every saved run is checked against a model that knows only which
// evidence belongs to which call. Two calls share child session A (a fresh launch, then a follow-up); a third runs alone
// in session B.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import {
  Arbitrary,
  Data,
  DateTime,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Match,
  Option,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";

import { Ledger } from "../src/feature/ledger/entry.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { openReview } from "../src/seal/seal.ts";
import {
  finish,
  finishRecovery,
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
  RecoveryRead,
  SessionRecord,
} from "./dispatch-property-support.ts";
import { bareSeal } from "./fixtures.ts";
import { runPromise, verifyLogs } from "./logs.ts";
import { check } from "./property.ts";

afterEach(verifyLogs);

// ---------- the trace language ----------

const SessionNameSchema = Schema.Literals(["A", "B"]);

const CallNameSchema = Schema.Literals(["c1", "c2", "c3"]);

/** The follow-up's own inbox item, or another marked prompt in the same session that belongs to no call. */
const ItemNameSchema = Schema.Literals(["followUp", "foreign"]);

const InboxActionSchema = Schema.Literals(["Enqueue", "Deliver", "Cancel"]);

const EndingSchema = Schema.Literals([
  "succeeded",
  "failed",
  "interrupted",
  "idle",
]);

const ReturnSchema = Schema.Literals([
  "running",
  "completed",
  "failed",
  "error",
]);

/** The subagent tool returns for a call: its child still running, completed, failed, or the tool itself errored. */
const ReturnedStep = Schema.TaggedStruct("Returned", {
  call: CallNameSchema,
  outcome: ReturnSchema,
});

/** The follow-up's own prompt is queued in session A's inbox. */
const EnqueueStep = Schema.TaggedStruct("Enqueue", {});

/** The follow-up's own prompt leaves the inbox into session A (queued first if it never was). */
const DeliverStep = Schema.TaggedStruct("Deliver", {});

/** The follow-up's own prompt is cancelled in the inbox (queued first if it never was). */
const CancelStep = Schema.TaggedStruct("Cancel", {});

/** A marked prompt that belongs to no call moves through session A's inbox. */
const ForeignStep = Schema.TaggedStruct("Foreign", {
  action: InboxActionSchema,
});

/** A session's execution ends. */
const EndStep = Schema.TaggedStruct("End", {
  ending: EndingSchema,
  session: SessionNameSchema,
});

const MissableSchema = Schema.Union([
  EnqueueStep,
  DeliverStep,
  CancelStep,
  EndStep,
]).pipe(Schema.toTaggedUnion("_tag"));

/** The host records a step, but its event never reaches the plugin, as one lost across a reload. */
const MissedStep = Schema.TaggedStruct("Missed", { step: MissableSchema });

/** A child calls a tool: its session works again. */
const ResumeStep = Schema.TaggedStruct("Resume", {
  session: SessionNameSchema,
});

/** The host's clock moves on a millisecond. */
const TickStep = Schema.TaggedStruct("Tick", {});

/** A child's execution begins with a tool call and ends, in the same millisecond; the plugin hears the end if `told`. */
const TurnStep = Schema.TaggedStruct("Turn", {
  ending: EndingSchema,
  session: SessionNameSchema,
  told: Schema.Boolean,
});

/** A host step the plugin may hear live. */
const LiveSchema = Schema.Union([
  ReturnedStep,
  EnqueueStep,
  DeliverStep,
  CancelStep,
  ForeignStep,
  EndStep,
  MissedStep,
  ResumeStep,
  TickStep,
  TurnStep,
]).pipe(Schema.toTaggedUnion("_tag"));

type Generated = typeof LiveSchema.Type;

/** The plugin reloads: a new instance over the same host and storage. */
const ReloadStep = Schema.TaggedStruct("Reload", {});

/** How many generated live steps may overlap one recovery sweep's read and its write. */
const MAX_DURING = 2;

/**
 * How many of the sweep's reads of a session may pass before the barrier holds one. The sweep reads a session's history,
 * its record, and, once nothing executes it here, its record again, always before its lock: holding a read under the
 * lock would leave the overlapping live steps waiting on it.
 */
const MAX_SKIP = 2;

/**
 * The recovery sweep, with up to `MAX_DURING` generated live steps overlapping its read of session `hold` after `skip`
 * others of it, and its write.
 */
const RecoverStep = Schema.TaggedStruct("Recover", {
  during: Schema.Array(LiveSchema).check(Schema.isMaxLength(MAX_DURING)),
  hold: SessionNameSchema,
  skip: Schema.Int.check(Schema.isBetween({ maximum: MAX_SKIP, minimum: 0 })),
});

const CommandSchema = Schema.Union([
  ...LiveSchema.members,
  ReloadStep,
  RecoverStep,
]).pipe(Schema.toTaggedUnion("_tag"));

type Command = typeof CommandSchema.Type;

/** The Liaison's subagent call: a fresh launch, or the follow-up to session A. */
const LaunchStep = Schema.TaggedStruct("Launch", { call: CallNameSchema });

/** OpenCode creates a fresh launch's child session, titled as the launch. */
const CreatedStep = Schema.TaggedStruct("Created", {
  session: SessionNameSchema,
});

const TraceStepSchema = Schema.Union([
  ...CommandSchema.members,
  LaunchStep,
  CreatedStep,
]).pipe(Schema.toTaggedUnion("_tag"));

type TraceStep = typeof TraceStepSchema.Type;

/** A live step as the host applies it: which inbox item moves, and whether the plugin hears of it. */
const InboxMove = Schema.TaggedStruct("InboxMove", {
  action: InboxActionSchema,
  item: ItemNameSchema,
  told: Schema.Boolean,
});

const HostEnd = Schema.TaggedStruct("HostEnd", {
  ending: EndingSchema,
  session: SessionNameSchema,
  told: Schema.Boolean,
});

const HostStepSchema = Schema.Union([
  ReturnedStep,
  InboxMove,
  HostEnd,
  ResumeStep,
  TickStep,
]).pipe(Schema.toTaggedUnion("_tag"));

type HostStep = typeof HostStepSchema.Type;

type InboxAction = typeof InboxActionSchema.Type;

const own = (action: InboxAction, told: boolean) =>
  InboxMove.make({ action, item: "followUp", told });

const missedOf = (step: typeof MissableSchema.Type) =>
  MissableSchema.match(step, {
    Cancel: () => own("Cancel", false),
    Deliver: () => own("Deliver", false),
    End: ({ ending, session }) =>
      HostEnd.make({ ending, session, told: false }),
    Enqueue: () => own("Enqueue", false),
  });

/** The host steps a generated step takes, in order; a turn is a resume and an end. */
const hostStepsOf = (cmd: Generated): readonly HostStep[] =>
  LiveSchema.match(cmd, {
    Cancel: () => [own("Cancel", true)],
    Deliver: () => [own("Deliver", true)],
    End: ({ ending, session }) => [
      HostEnd.make({ ending, session, told: true }),
    ],
    Enqueue: () => [own("Enqueue", true)],
    Foreign: ({ action }) => [
      InboxMove.make({ action, item: "foreign", told: true }),
    ],
    Missed: ({ step }) => [missedOf(step)],
    Resume: (resume) => [resume],
    Returned: (returned) => [returned],
    Tick: (tick) => [tick],
    Turn: ({ ending, session, told }) => [
      ResumeStep.make({ session }),
      HostEnd.make({ ending, session, told }),
    ],
  });

/** Steps before the follow-up to session A is launched, and after. */
interface Scenario {
  readonly after: readonly Command[];
  readonly before: readonly Command[];
}

const MAX_BEFORE = 4;
const MAX_AFTER = 16;

/** One of `choices`, each as likely as its weight; it shrinks toward the first. */
const weighted = <A>(
  first: readonly [number, Arbitrary.Arbitrary<A>],
  ...rest: readonly (readonly [number, Arbitrary.Arbitrary<A>])[]
) => {
  const choices = [first, ...rest];
  const total = choices.reduce((sum, [weight]) => sum + weight, 0);

  return Arbitrary.flatMap(
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: total - 1, minimum: 0 }))
    ),
    (roll) => {
      let left = roll;

      for (const [weight, arbitrary] of choices) {
        if (left < weight) {
          return arbitrary;
        }

        left -= weight;
      }

      return first[1];
    }
  );
};

/** A missed step: mostly an execution's end, which only the host's record keeps. */
const missed = Arbitrary.map(
  weighted<typeof MissableSchema.Type>(
    [1, Arbitrary.schema(EnqueueStep)],
    [1, Arbitrary.schema(DeliverStep)],
    [1, Arbitrary.schema(CancelStep)],
    [3, Arbitrary.schema(EndStep)]
  ),
  (step) => MissedStep.make({ step })
);

/**
 * A live step. A child mostly calls tools and ends turns, and the clock rarely moves between them, so most steps share
 * a millisecond with the one before: a tick is a rare step of its own, never implied.
 */
const liveCommand = weighted<Generated>(
  [1, Arbitrary.schema(TickStep)],
  [2, Arbitrary.schema(ReturnedStep)],
  [1, Arbitrary.schema(EnqueueStep)],
  [1, Arbitrary.schema(DeliverStep)],
  [1, Arbitrary.schema(CancelStep)],
  [1, Arbitrary.schema(ForeignStep)],
  [3, Arbitrary.schema(EndStep)],
  [3, missed],
  [3, Arbitrary.schema(ResumeStep)],
  [10, Arbitrary.schema(TurnStep)]
);

/** A live step racing a sweep's read: mostly a child beginning new work. */
const racingCommand = weighted<Generated>(
  [1, Arbitrary.schema(TickStep)],
  [1, Arbitrary.schema(ReturnedStep)],
  [1, Arbitrary.schema(EnqueueStep)],
  [1, Arbitrary.schema(DeliverStep)],
  [1, Arbitrary.schema(CancelStep)],
  [1, Arbitrary.schema(ForeignStep)],
  [2, Arbitrary.schema(EndStep)],
  [2, missed],
  [14, Arbitrary.schema(ResumeStep)],
  [2, Arbitrary.schema(TurnStep)]
);

/** A recovery sweep holding one of its reads of either session before its lock, overlapped by live steps. */
const recoverCommand = Arbitrary.map(
  Arbitrary.all({
    during: Arbitrary.array(racingCommand, {
      maxLength: MAX_DURING,
      minLength: 1,
    }),
    hold: Arbitrary.schema(SessionNameSchema),
    skip: Arbitrary.schema(RecoverStep.fields.skip),
  }),
  ({ during, hold, skip }) => RecoverStep.make({ during, hold, skip })
);

const command = weighted<Command>(
  [26, liveCommand],
  [1, Arbitrary.schema(ReloadStep)],
  [8, recoverCommand]
);

const scenarios = Arbitrary.all({
  after: Arbitrary.array(command, { maxLength: MAX_AFTER }),
  before: Arbitrary.array(command, { maxLength: MAX_BEFORE }),
});

// ---------- the world ----------

const LEAD = SessionIdSchema.make("ses_lead");
const SEAL = SealIdSchema.make("directorate-20260101000000-aaaaaa");
const SESSION = { A: "ses_a", B: "ses_b" } as const;
const ITEM = { followUp: "msg_followup", foreign: "msg_foreign" } as const;
const STARTED = Date.parse("2026-01-01T00:00:00.000Z");

type CallName = typeof CallNameSchema.Type;

type SessionName = typeof SessionNameSchema.Type;

type ItemName = typeof ItemNameSchema.Type;

const CALL_NAMES = CallNameSchema.literals;

/** Each call's child session, and whether it continues that session (a follow-up) or starts it. */
const CALLS = {
  c1: { followUp: false, prompt: "question: q1", session: "A" },
  c2: { followUp: true, prompt: "question: q2", session: "A" },
  c3: { followUp: false, prompt: "question: q3", session: "B" },
} as const satisfies Record<
  CallName,
  { followUp: boolean; prompt: string; session: SessionName }
>;

/** The call that starts each session. */
const FRESH = { A: "c1", B: "c3" } as const satisfies Record<
  SessionName,
  CallName
>;

/** A saved run as the oracle compares it. */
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
  readonly activeSince: Map<CallName, number>;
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

// ---------- the oracle: live steps ----------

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

/** What a live step may do to each run, given the saved runs before it and the evidence the plugin has heard. */
const expectLive = (cmd: HostStep, pre: Rows, model: Model, at: number) =>
  HostStepSchema.match(cmd, {
    HostEnd: (end) => expectEnd(end, pre, model, at),
    InboxMove: (move) => expectInbox(move, pre, model),
    Resume: (resume) => expectResume(resume, pre),
    Returned: (returned) => expectReturned(returned, pre),
    Tick: (): Expectation => ({}),
  });

// ---------- the oracle: the recovery sweep ----------

/** The host record shows a settled session: it ended, and is not executing. */
const isSettledRecord = (record: SessionRecord) =>
  record.idle !== undefined && !record.executing;

/** A fresh run settles from a settled record it started before, read since it last became outstanding. */
const expectFreshRecovery = (
  call: CallName,
  row: Row,
  end: RecoveryRead,
  model: Model
): Expectation => {
  const started = model.launched.get(call) ?? Infinity;
  const since = model.activeSince.get(call) ?? 0;
  const { idle, outcome } = end.record;

  return idle !== undefined && started <= idle && end.moment >= since
    ? { [call]: [withStatus(row, settledAs(outcome))] }
    : {};
};

/** The follow-up's own promoted prompt in a history: by its inbox item, else by its exact text since it started. */
const promotedInput = (row: Row, context: RecoveryRead, model: Model) => {
  const started = model.launched.get("c2") ?? Infinity;

  return context.record.history.findIndex(
    (entry) =>
      entry.kind === "input" &&
      (row.inbox
        ? entry.id === row.inbox
        : entry.text === model.followUpText && entry.at >= started)
  );
};

/** The follow-up is delivered by its own promoted prompt, and ends with the first turn after it. */
const expectFollowUpRecovery = (
  row: Row,
  end: RecoveryRead,
  context: RecoveryRead | undefined,
  model: Model
): Expectation => {
  const since = model.activeSince.get("c2") ?? 0;

  if (!context || context.moment < since || end.moment < since) {
    return {};
  }

  const input = promotedInput(row, context, model);
  const { history } = context.record;
  const promoted = history[input];

  if (!promoted) {
    return {};
  }

  const turn = history.slice(input + 1).find((entry) => entry.kind === "turn");

  const delivered = { ...row, delivered: true, inbox: promoted.id };

  if (turn?.kind === "turn") {
    return { c2: [withStatus(delivered, settledAs(turn.outcome))] };
  }

  return row.delivered ? {} : { c2: [withStatus(delivered, "running")] };
};

/**
 * What the sweep's write for `sessions` may do, given what it read from the host and each session's revision when the
 * write was decided (`now`). A session's end is a settled record the host still showed then: one of the reads made
 * since the host last changed that session (the same revision, however many milliseconds apart). A follow-up's is its
 * own promoted prompt in a history read since then, and the first turn after it. A sweep that saw the host change while
 * it read may also leave the run to the next sweep; one that saw no change must settle it. Evidence read before a run
 * last became outstanding belongs to an older execution.
 */
const expectRecovery = (
  reads: readonly RecoveryRead[],
  sessions: readonly SessionName[],
  current: (session: SessionName) => number,
  pre: Rows,
  model: Model
) => {
  const expectation: Expectation = {};

  for (const name of sessions) {
    const session = SESSION[name];
    const read = reads.filter((r) => r.session === session);
    const revision = current(name);

    const latest = read.slice(
      read.findLastIndex((r) => r.record.revision !== revision) + 1
    );

    const end = latest.find(
      (r) => r.kind === "get" && isSettledRecord(r.record)
    );

    const context = latest.find((r) => r.kind === "context");
    const quiet = latest.length === read.length;

    for (const call of CALL_NAMES) {
      const row = pre.get(call);

      if (!end || !row || row.session !== session || !isOutstanding(row)) {
        continue;
      }

      const settled = CALLS[call].followUp
        ? expectFollowUpRecovery(row, end, context, model)
        : expectFreshRecovery(call, row, end, model);

      const allowed = settled[call];

      if (allowed) {
        expectation[call] = quiet ? allowed : [...allowed, row];
      }
    }
  }

  return expectation;
};

// ---------- running a trace ----------

const rowsOf = (plugin: PluginInstance) =>
  plugin.load(SEAL).pipe(
    Effect.map(
      (seal) =>
        new Map(
          seal.children.flatMap((c) => {
            const call = CALL_NAMES.find((name) => name === c.call);

            return call
              ? [
                  [
                    call,
                    {
                      delivered: c.followUp?.delivered === true,
                      inbox: c.followUp?.inbox,
                      session: c.session,
                      status: c.status,
                    },
                  ] as const,
                ]
              : [];
          })
        )
    )
  );

const same = (a: Row | undefined, b: Row | undefined) => show(a) === show(b);

/** Fails unless every run is as `expectation` allows (unnamed runs unchanged); then notes runs that became outstanding. */
const judge = (
  model: Model,
  step: string,
  pre: Rows,
  post: Rows,
  expectation: Expectation
) =>
  Effect.gen(function* judged() {
    for (const call of CALL_NAMES) {
      const allowed = expectation[call] ?? [pre.get(call)];
      const actual = post.get(call);

      if (!allowed.some((row) => same(row, actual))) {
        return yield* new Violation({
          actual: show(actual),
          call,
          expected: allowed.map(show),
          step,
          trace: [...model.trace],
        });
      }

      if (!isOutstanding(pre.get(call)) && isOutstanding(actual)) {
        model.activeSince.set(call, model.moment);
      }
    }
  });

interface World {
  readonly host: FakeHost;
  readonly model: Model;
  plugin: PluginInstance;
  readonly stateDir: string;
}

const sessionRecord = (world: World, name: SessionName) =>
  world.host.record(SESSION[name]);

/** The Liaison's subagent call: a fresh launch, or a follow-up to session A. Keeps the title and prompt it sent on. */
const launch = (world: World, call: CallName) =>
  Effect.gen(function* launched() {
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

const applyReturned = (
  world: World,
  { call, outcome }: typeof ReturnedStep.Type
) =>
  Effect.gen(function* returned() {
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
const applyInbox = (world: World, move: typeof InboxMove.Type) =>
  Effect.gen(function* inbox() {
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

const applyEnd = (world: World, end: typeof HostEnd.Type) =>
  Effect.gen(function* ended() {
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

const applyResume = (world: World, { session }: typeof ResumeStep.Type) =>
  Effect.gen(function* resumed() {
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

/** Applies a live step to the host and the plugin; false if it does not apply in this state (then nothing happens). */
const applyLive = (world: World, cmd: HostStep) =>
  HostStepSchema.match(cmd, {
    HostEnd: (end) => applyEnd(world, end),
    InboxMove: (move) => applyInbox(world, move),
    Resume: (resume) => applyResume(world, resume),
    Returned: (returned) => applyReturned(world, returned),
    Tick: () => TestClock.adjust("1 millis").pipe(Effect.as(true)),
  });

/** What the plugin heard about the follow-up's own prompt, now that the step was applied and checked. */
const noteHeard = (world: World, cmd: HostStep, pre: Rows, heard: Model) =>
  Match.value(cmd).pipe(
    Match.tag("InboxMove", ({ action, item, told }) => {
      if (!told || item !== "followUp") {
        return;
      }

      if (action === "Enqueue" && pre.has("c2")) {
        world.model.enqueuedKnown = true;
      }

      if (
        action === "Deliver" &&
        heard.enqueuedKnown &&
        !heard.deliveredKnown &&
        isOutstanding(pre.get("c2"))
      ) {
        world.model.deliveredKnown = true;
      }
    }),
    Match.orElse(() => {})
  );

/** Runs one live step: applies it, then checks every saved run against what its evidence allows. */
const liveStep = (world: World, cmd: HostStep, label: string) =>
  Effect.gen(function* step() {
    const { model } = world;
    const pre = yield* rowsOf(world.plugin);
    const expectation = expectLive(cmd, pre, model, yield* now);
    const heard = { ...model };

    if (!(yield* applyLive(world, cmd))) {
      model.trace.push(`${label} ${describe(cmd)} (does not apply: skipped)`);

      return;
    }

    model.trace.push(`${label} ${describe(cmd)}`);

    yield* judge(model, label, pre, yield* rowsOf(world.plugin), expectation);
    noteHeard(world, cmd, pre, heard);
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

/** Live steps run while the sweep holds its read, or after it finished without reading anything. */
const runDuring = (
  world: World,
  during: readonly Generated[],
  label: string,
  when: string
) =>
  Effect.forEach(
    during,
    (cmd, i) =>
      Effect.suspend(() => {
        world.model.moment += 1;

        return hostStep(world, cmd, `${label}.${i + 1} (${when})`);
      }),
    { discard: true }
  );

const readList = (reads: readonly RecoveryRead[]) =>
  reads.map((r) => `${r.kind} ${r.session}@step${r.moment}`).join(", ") ||
  "nothing";

/** The sessions `reads` read, by name. */
const readSessions = (reads: readonly RecoveryRead[]) =>
  SessionNameSchema.literals.filter((name) =>
    reads.some((r) => r.session === SESSION[name])
  );

/**
 * The recovery sweep, forced to overlap: a barrier holds its read of session `hold` after `skip` others of it until the
 * overlapping live steps have run and been checked, then the sweep writes from what it read. What it wrote for the
 * sessions it finished before that read is judged when the barrier holds it.
 */
const recoverStep = (
  world: World,
  { during, hold, skip }: typeof RecoverStep.Type,
  label: string
) =>
  Effect.gen(function* recovering() {
    const { host, model } = world;

    const revisionOf = (name: SessionName) =>
      host.record(SESSION[name]).revision;

    const pre = yield* rowsOf(world.plugin);
    const reading = yield* Deferred.make<true>();
    const release = yield* Deferred.make<true>();

    host.reads.length = 0;
    host.state.moment = model.moment;
    host.state.recording = true;
    host.state.barrier = Option.some({
      reading,
      release,
      session: SESSION[hold],
      skip,
    });
    model.trace.push(
      `${label} Recover (sweep reads the host, holding its read ${skip + 1} of ${hold})`
    );

    const fiber = yield* world.plugin.recover(SEAL);

    // Held at its first read of the session, or finished without reading it.
    const held = yield* Effect.raceFirst(
      Deferred.await(reading),
      Effect.as(finishRecovery(host, fiber), false)
    );

    host.state.barrier = Option.none();
    let from = pre;
    let judged: readonly SessionName[] = [];

    if (held) {
      const earlier = host.reads.filter((r) => r.session !== SESSION[hold]);
      const atHold = yield* rowsOf(world.plugin);
      judged = readSessions(earlier);

      model.trace.push(
        `${label} Recover (sweep wrote ${judged.join(", ") || "nothing"} before holding) after reading ${readList(earlier)}`
      );

      yield* judge(
        model,
        `${label} (sweep write before the hold)`,
        pre,
        atHold,
        expectRecovery(earlier, judged, revisionOf, pre, model)
      );

      from = atHold;
      yield* runDuring(world, during, label, "overlapping the sweep");
    }

    const beforeWrite = yield* rowsOf(world.plugin);
    host.state.moment = model.moment;
    host.state.holding = false;
    yield* Deferred.succeed(release, true);

    const exit = yield* finishRecovery(host, fiber);
    host.state.recording = false;
    assert.ok(
      Exit.isSuccess(exit),
      `the recovery sweep failed: ${String(exit)}`
    );

    const reads = [...host.reads];
    model.trace.push(
      `${label} Recover (sweep writes) after reading ${readList(reads)}`
    );

    // Unless it was held, the sweep wrote before anything else ran: judge it against the runs it started from.
    const written = held ? beforeWrite : from;

    // Nothing changes the host from the barrier's release until the sweep ends: what it shows now, it showed then.
    const expectation = expectRecovery(
      reads,
      SessionNameSchema.literals.filter((name) => !judged.includes(name)),
      revisionOf,
      written,
      model
    );

    yield* judge(
      model,
      `${label} (sweep write)`,
      written,
      yield* rowsOf(world.plugin),
      expectation
    );

    // The sweep found the follow-up's own prompt promoted.
    if (expectation.c2?.some((row) => row?.delivered)) {
      model.enqueuedKnown = true;
      model.deliveredKnown = true;
    }

    if (!held) {
      yield* runDuring(world, during, label, "after the sweep");
    }

    return reads;
  });

/** Launches and claims are checked like every other step: they create or link only their own call's run. */
const setupStep = (
  world: World,
  step: typeof LaunchStep.Type | typeof CreatedStep.Type,
  label: string
) =>
  Effect.gen(function* setup() {
    const { model } = world;
    const pre = yield* rowsOf(world.plugin);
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
    yield* judge(model, label, pre, yield* rowsOf(world.plugin), expectation);
  });

/** A plugin reload changes no saved run; the new instance must still route what follows. */
const reloadStep = (world: World, label: string) =>
  Effect.gen(function* reload() {
    const pre = yield* rowsOf(world.plugin);
    yield* world.plugin.close;
    world.plugin = yield* loadPlugin(world.host, world.stateDir);
    world.model.trace.push(`${label} Reload`);
    yield* judge(world.model, label, pre, yield* rowsOf(world.plugin), {});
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
      Missed: live,
      Recover: (recover) =>
        recoverStep(world, recover, label).pipe(Effect.asVoid),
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

  yield* openReview(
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
  ).pipe(plugin.provide);

  yield* plugin.record(LEAD, SEAL);

  const world: World = {
    host,
    model: {
      activeSince: new Map(),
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
    stateDir,
  };

  return world;
});

/**
 * Runs a scenario on a fresh host, state directory, clock, and plugin: setup, `before`, the follow-up to session A, then
 * `after`, checking every saved run after each step; then, if given, a final recovery sweep. Returns the saved runs at
 * the end, the sweep's reads, and the world for inspection.
 */
const runScenario = (scenario: Scenario, recover?: typeof RecoverStep.Type) =>
  Effect.gen(function* scenarioRun() {
    const world = yield* freshWorld;

    const steps: readonly TraceStep[] = [
      ...SETUP,
      ...scenario.before,
      LaunchStep.make({ call: "c2" }),
      ...scenario.after,
    ];

    for (const [i, step] of steps.entries()) {
      yield* runStep(world, step, `#${i + 1}`);
    }

    const label = `#${steps.length + 1}`;

    const reads = recover
      ? yield* Effect.suspend(() => {
          world.model.moment += 1;

          return recoverStep(world, recover, label);
        })
      : [];

    const rows = yield* rowsOf(world.plugin);
    yield* world.plugin.close;

    return { reads, rows, world };
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(TestClock.layer(), NodeFileSystem.layer))
  );

// ---------- the specification ----------

const SEED = 20_261_127;
const RUNS = 600;

test("generated traces: every saved run changes only with evidence that belongs to it, and settles once it has that evidence", () =>
  runPromise(
    check(
      scenarios,
      (scenario) => runScenario(scenario).pipe(Effect.as(true)),
      { runs: RUNS, seed: SEED, size: MAX_AFTER }
    ).pipe(Effect.asVoid)
  ));

const statuses = (rows: Rows) =>
  Object.fromEntries(CALL_NAMES.map((call) => [call, show(rows.get(call))]));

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

test("a recovery sweep that read a settled record before a live failure arrived does not overwrite that failure", () =>
  runPromise(
    Effect.gen(function* overlapping() {
      const { reads, rows, world } = yield* runScenario(
        {
          after: [
            EnqueueStep.make({}),
            DeliverStep.make({}),
            // Missed: the host settled session A as succeeded, but the plugin never heard.
            MissedStep.make({
              step: EndStep.make({ ending: "succeeded", session: "A" }),
            }),
            TickStep.make({}),
          ],
          before: [],
        },
        RecoverStep.make({
          during: [EndStep.make({ ending: "failed", session: "A" })],
          hold: "A",
          skip: 0,
        })
      );

      // The sweep's first read came before the live failure and saw success; its write came after the failure.
      const [first] = reads;
      assert.ok(first);
      assert.equal(first.session, SESSION.A);
      assert.equal(first.record.outcome, "succeeded");
      assert.ok(first.moment < world.model.moment);
      assert.ok(
        world.model.trace.some((line) => line.includes("overlapping the sweep"))
      );

      assert.deepEqual(statuses(rows), {
        c1: "failed @ses_a",
        c2: "failed @ses_a inbox=msg_followup delivered",
        c3: "running @ses_b",
      });
    })
  ));

test("a recovery sweep that read a settled record before its run completed live and resumed does not settle the resumed run", () =>
  runPromise(
    Effect.gen(function* resumedDuringSweep() {
      const { reads, rows } = yield* runScenario(
        {
          after: [
            ReturnedStep.make({ call: "c1", outcome: "completed" }),
            ReturnedStep.make({ call: "c2", outcome: "error" }),
            MissedStep.make({
              step: EndStep.make({ ending: "succeeded", session: "B" }),
            }),
            TickStep.make({}),
          ],
          before: [],
        },
        RecoverStep.make({
          during: [
            EndStep.make({ ending: "succeeded", session: "B" }),
            ResumeStep.make({ session: "B" }),
          ],
          hold: "B",
          skip: 0,
        })
      );

      assert.equal(reads[0]?.session, SESSION.B);
      assert.deepEqual(statuses(rows), {
        c1: "completed @ses_a",
        c2: "absent",
        c3: "running @ses_b",
      });
    })
  ));

test("a recovery sweep whose settled read the host no longer shows when it writes leaves the run to the next sweep", () =>
  runPromise(
    Effect.gen(function* endedAgainDuringSweep() {
      const { reads, rows } = yield* runScenario(
        {
          after: [
            ReturnedStep.make({ call: "c1", outcome: "completed" }),
            ReturnedStep.make({ call: "c2", outcome: "error" }),
            MissedStep.make({
              step: EndStep.make({ ending: "succeeded", session: "B" }),
            }),
            TickStep.make({}),
          ],
          before: [],
        },
        // Another turn of session B ends unheard while the sweep holds its record of the earlier one, read again once
        // nothing executed the session here.
        RecoverStep.make({
          during: [
            TickStep.make({}),
            MissedStep.make({
              step: EndStep.make({ ending: "failed", session: "B" }),
            }),
          ],
          hold: "B",
          skip: 2,
        })
      );

      assert.equal(reads[0]?.session, SESSION.B);
      assert.equal(reads[0]?.record.outcome, "succeeded");
      assert.deepEqual(statuses(rows), {
        c1: "completed @ses_a",
        c2: "absent",
        c3: "running @ses_b",
      });
    })
  ));

test("a recovery sweep whose settled read a new execution resumed within the same millisecond leaves the run to the next sweep", () =>
  runPromise(
    Effect.gen(function* resumedInTheSameMillisecond() {
      // Nothing moves the clock: session B runs two turns, both unheard, and resumes, all in one millisecond.
      const turn = [
        ResumeStep.make({ session: "B" }),
        MissedStep.make({
          step: EndStep.make({ ending: "succeeded", session: "B" }),
        }),
      ];

      const { reads, rows, world } = yield* runScenario(
        {
          after: [
            ReturnedStep.make({ call: "c1", outcome: "completed" }),
            ReturnedStep.make({ call: "c2", outcome: "error" }),
            ...turn,
            ...turn,
          ],
          before: [],
        },
        // Held at its record of session B, read again once nothing executed the session here.
        RecoverStep.make({
          during: [ResumeStep.make({ session: "B" })],
          hold: "B",
          skip: 2,
        })
      );

      // The record the sweep read still shows the same busy and idle times when it writes; only the history moved on.
      const b = reads.filter((r) => r.session === SESSION.B);
      const [read] = b;
      const last = b.at(-1);
      assert.ok(read && last);
      assert.equal(read.record.busy, last.record.busy);
      assert.equal(read.record.idle, last.record.idle);
      assert.ok(read.record.revision < last.record.revision);
      assert.equal(world.host.record(SESSION.B).executing, true);
      assert.equal(read.record.busy, STARTED);
      assert.equal(read.record.idle, STARTED + 1);

      assert.deepEqual(statuses(rows), {
        c1: "completed @ses_a",
        c2: "absent",
        c3: "running @ses_b",
      });
    })
  ));

test("a recovery sweep leaves a run alone while its session executes, though a start within the millisecond of two ends looks older than they do", () =>
  runPromise(
    Effect.gen(function* startedBehindItsEnd() {
      const { reads, rows, world } = yield* runScenario(
        {
          after: [
            ReturnedStep.make({ call: "c2", outcome: "error" }),
            // Two turns of session A end unheard, and a third begins, all in one millisecond.
            MissedStep.make({
              step: EndStep.make({ ending: "succeeded", session: "A" }),
            }),
            MissedStep.make({
              step: EndStep.make({ ending: "failed", session: "A" }),
            }),
            ResumeStep.make({ session: "A" }),
          ],
          before: [],
        },
        RecoverStep.make({ during: [], hold: "A", skip: 0 })
      );

      // The host stamped the second end a millisecond past the first, so the start looks older than the end.
      const read = reads.find((r) => r.session === SESSION.A);
      assert.ok(read);
      assert.equal(read.record.busy, STARTED);
      assert.equal(read.record.idle, STARTED + 1);
      assert.equal(world.host.record(SESSION.A).executing, true);

      assert.deepEqual(statuses(rows), {
        c1: "running @ses_a",
        c2: "absent",
        c3: "running @ses_b",
      });
    })
  ));
