// Ship's prompt handoff, specified from the host's side. Each run loads the real plugin on a controlled host, seeded
// with a paused ship whose reported review has a confirmed finding, and drives it with generated turns: the user's
// resume, edits to the reviewed tree, deliveries, model requests, turn outcomes, duplicate and missed callbacks, foreign
// inputs, missed failures and user prompts, turns that begin in the millisecond two others end, reloads, recovery
// sweeps, and host faults at intent write, admission, and acknowledgment write. A model of what the host recorded, kept
// apart from anything Ship stores, checks after every step that:
// - each input Ship sends is already named by its stored record when the host first sees it (durable intent);
// - no input is sent while an earlier Ship input may still be queued, so an uncertain admission is never re-sent;
// - a command prompt is sent only by a `/directorate-ship resume`, once;
// - an automatic continuation is sent only after Ship's previous input reached the history and a turn succeeded after
//   it, with no failed or interrupted turn and no ordinary user prompt between, told or not: rendering alone, a
//   duplicate callback, or a second look at the same success cannot advance Ship;
// - no automatic continuation is sent while the session is executing a turn, which may yet fail, even when the host's
//   times make its start look older than the last end;
// - only a promoted Ship marker is rendered, and Ship keeps naming an input the host still queues;
// - once the plugin is told a turn ended or sweeps, Ship no longer waits on an input whose turn the host recorded as
//   settled while the session is idle: missed callbacks are made up from the host's record;
// - the plugin warns, or a command dies, only when the host failed.
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";

import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import {
  Arbitrary,
  Cause,
  Clock,
  Data,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";

import { runPromise, verifyLogs } from "./logs.ts";
import { check } from "./property.ts";
import {
  dispose,
  edit,
  ended,
  plugins,
  prepare,
  reset,
  SHIP_KEY,
  started,
  storedInboxOf,
  tick,
  virtual,
} from "./ship-property-support.ts";
import type {
  BusEvent,
  Fault,
  Fixture,
  Host,
  InboxItem,
  ModelMessages,
  Plugins,
} from "./ship-property-support.ts";

afterEach(verifyLogs);

/** Everything the host can do in one step. */
const COMMANDS = [
  "resume",
  "edit",
  "deliver",
  "deliver-missed",
  "deliver-again",
  "deliver-foreign",
  "deliver-unknown",
  "user-prompt",
  "cancel",
  "render",
  "succeed",
  "succeed-missed",
  "succeed-again",
  "fail",
  "fail-missed",
  "interrupt",
  "interrupt-missed",
  "user-prompt-missed",
  "overrun",
  "reload",
  "sweep",
  "fault-intent",
  "fault-refuse",
  "fault-lost",
  "fault-uncertain",
  "fault-ack",
  "crash",
  "hold",
  "hold-reload",
] as const;

type Command = (typeof COMMANDS)[number];

/** A broken rule: where, which, and what the model expected against what the host saw. */
class Violation extends Data.TaggedError("Violation")<{
  actual: string;
  command: Command;
  expected: string;
  rule: string;
  step: number;
  trace: readonly string[];
}> {
  override get message() {
    return [
      `${this.rule}, at step ${this.step} (${this.command})`,
      `expected: ${this.expected}`,
      `actual: ${this.actual}`,
      "commands:",
      ...this.trace.map((line, index) =>
        index === this.step ? `${line}  <-` : line
      ),
    ].join("\n");
  }
}

/** What the host recorded, by its sequence numbers: kept apart from anything Ship stores. */
interface Model {
  /** When the session last went busy: the host promoted an input. */
  busy: number;
  /** Edits made to the tree so far. */
  edits: number;
  /** Each failed or interrupted turn's end. */
  failures: number[];
  /** When each input reached the session's history. */
  promoted: Map<string, number>;
  /** The span of each `/directorate-ship resume`, and how many inputs were sent before it. */
  resumes: { end: number; sent: number; start: number }[];
  /** The plan texts the host saw rendered, by the message they replaced. */
  rendered: Map<string, string>;
  /** Each successful turn's end. */
  successes: number[];
  /** Each turn's end, whatever its outcome. */
  turns: number[];
  /** The last terminal event, for duplicates. */
  terminal: BusEvent | undefined;
  /** When each ordinary user input reached the history. */
  users: number[];
  /** Inputs already checked. */
  checked: number;
  /** The overlap closes the plugin during the held admission. */
  reloadOnHold: boolean;
}

const USER_TEXT = "Work on something else.";

const FAILURE = { message: "provider failed", type: "APIError" };

/** What each terminal event carries besides its session. */
const TERMINAL_DATA = {
  failed: { error: { message: FAILURE.message } },
  interrupted: { reason: "user" },
  succeeded: {},
};

/** The model request the host assembles from the session's history: every input as a user message. */
const modelMessages = (
  history: readonly (InboxItem | SessionMessage.Idle)[]
): ModelMessages =>
  history.flatMap((entry) => {
    if (entry.type === "idle") {
      return [];
    }

    const content = [{ text: entry.payload.text, type: "text" as const }];
    const { metadata } = entry.payload;

    return metadata === undefined
      ? [{ content, id: entry.id, role: "user" as const }]
      : [{ content, id: entry.id, metadata, role: "user" as const }];
  });

const textOf = (message: ModelMessages[number]) =>
  message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");

/** The commands that tell the plugin what the host recorded: a turn's end, or a recovery sweep. */
const INFORMS: ReadonlySet<Command> = new Set([
  "succeed",
  "succeed-again",
  "fail",
  "interrupt",
  "sweep",
]);

const StoredStatusSchema = Schema.Struct({ status: Schema.String });

/** The saved ship's status. */
const statusOf = (record: Schema.Json | undefined) =>
  Schema.decodeUnknownSync(StoredStatusSchema)(record).status;

/** Whether the saved ship still drives: waiting for its input, or active. */
const isRunning = (record: Schema.Json | undefined) =>
  record !== undefined && ["waiting", "active"].includes(statusOf(record));

/** One run's interpreter: the host's side of each command, and the checks after it. */
const interpreter = (
  fixture: Fixture,
  host: Host,
  loader: Plugins,
  commands: readonly Command[]
) => {
  const { lead } = fixture;
  const trace = commands.map((command, index) => `${index}: ${command}`);

  const model: Model = {
    busy: 0,
    checked: 0,
    edits: 0,
    failures: [],
    promoted: new Map(),
    reloadOnHold: false,
    rendered: new Map(),
    resumes: [],
    successes: [],
    terminal: undefined,
    turns: [],
    users: [],
  };

  const history = () => {
    const entries = host.history.get(lead) ?? [];
    host.history.set(lead, entries);

    return entries;
  };

  const now = Clock.currentTimeMillis;

  /** The step being run, which any violation is reported at. */
  let step = 0;

  const violation = (rule: string, expected: string, actual: string) =>
    new Violation({
      actual,
      command: commands[step] ?? "resume",
      expected,
      rule,
      step,
      trace,
    });

  const emit = (event: BusEvent) =>
    loader.live.pipe(Effect.flatMap((plugin) => plugin.bus.emit(event)));

  /** Resolves once every event queued before it has been handled. */
  const flush = emit({ data: {}, type: "property.flush" });

  /** The host assembles a model request: only Ship's promoted markers may come back rewritten. */
  const render = () =>
    Effect.gen(function* rendering() {
      const messages = modelMessages(history());
      const shown = messages.map(textOf);
      const plugin = yield* loader.live;
      yield* plugin.context(lead, messages);

      for (const [index, message] of messages.entries()) {
        const text = textOf(message);

        if (text === shown[index]) {
          continue;
        }

        const { id } = message;

        const ours =
          id !== undefined &&
          model.promoted.has(id) &&
          host.attempts.some(
            (attempt) => attempt.automatic && attempt.id === id
          );

        if (!ours) {
          return yield* violation(
            "only a promoted Ship marker is rendered",
            `message ${message.id} unchanged`,
            `rewritten to ${JSON.stringify(text.slice(0, 80))}`
          );
        }

        model.rendered.set(id, text);
      }
    });

  /**
   * Runs one plugin-facing action. With an admission held, it overlaps the held admission with a model request, a
   * duplicate of the last terminal event, and (for `hold-reload`) the plugin's reload, then releases it.
   */
  const act = <A, E>(action: Effect.Effect<A, E>) =>
    Effect.gen(function* overlap() {
      if (host.armed !== "hold") {
        return yield* Effect.exit(action);
      }

      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();
      host.gate = { entered, release };

      const running = yield* Effect.forkChild(Effect.exit(action));

      const held = yield* Effect.raceFirst(
        Fiber.await(running).pipe(Effect.as(false)),
        Deferred.await(entered).pipe(Effect.as(true))
      );

      host.gate = undefined;

      // Nothing admitted: the hold stays armed for the next action that admits.
      if (!held) {
        return yield* Fiber.join(running);
      }

      const plugin = yield* loader.live;
      const rendering = yield* Effect.forkChild(render());

      if (model.terminal) {
        yield* plugin.bus.post(model.terminal);
      }

      const closing = model.reloadOnHold
        ? yield* Effect.forkChild(
            loader.detach.pipe(
              Effect.flatMap((old) => (old ? old.close : Effect.void))
            )
          )
        : undefined;

      yield* Deferred.succeed(release, true);

      if (closing) {
        yield* Fiber.join(closing);
        yield* loader.wake;
      }

      const exit = yield* Fiber.join(running);
      yield* Fiber.join(rendering);

      if (closing) {
        yield* loader.load;
      }

      return exit;
    });

  /** The host promotes its oldest queued input into the history, telling the plugin unless `told` is false. */
  const promote = (told: boolean) =>
    Effect.gen(function* promoting() {
      const item = host.queued.shift();

      if (!item) {
        return;
      }

      model.busy = tick(host);
      model.promoted.set(item.id, model.busy);
      history().push(item);
      started(host, lead, yield* now);

      if (told) {
        yield* act(
          emit({
            data: { inboxID: item.id, sessionID: lead },
            type: "session.inbox.delivered",
          })
        );
      }

      return item;
    });

  /** An ordinary user prompt, promoted into the history without the plugin hearing of it. */
  const userUnheard = Effect.sync(() => {
    const seq = tick(host);
    const id = SessionMessage.ID.create();

    model.promoted.set(id, seq);
    model.users.push(seq);
    history().push({
      delivery: "queue",
      id,
      payload: { text: USER_TEXT },
      sessionID: Session.ID.make(lead),
      time: { created: DateTime.makeUnsafe(0) },
      type: "user",
    });
  });

  /** An input that is not Ship's, queued and promoted at once, then announced. */
  const foreign = (item: InboxItem) =>
    Effect.gen(function* announcing() {
      const seq = tick(host);
      model.promoted.set(item.id, seq);
      history().push(item);

      yield* act(
        emit({
          data: { inboxID: item.id, item, sessionID: lead },
          type: "session.inbox.enqueued",
        }).pipe(
          Effect.andThen(
            emit({
              data: { inboxID: item.id, sessionID: lead },
              type: "session.inbox.delivered",
            })
          )
        )
      );

      return seq;
    });

  /** A turn settles with `outcome`; the plugin hears of it unless `told` is false. */
  const settle = (
    outcome: "succeeded" | "failed" | "interrupted",
    told: boolean
  ) =>
    Effect.gen(function* settling() {
      const at = yield* now;
      const seq = tick(host);

      const turn = SessionMessage.Idle.make({
        id: SessionMessage.ID.create(),
        outcome,
        time: { created: DateTime.makeUnsafe(at) },
        type: "idle",
      });

      history().push(
        outcome === "failed"
          ? SessionMessage.Idle.make({ ...turn, error: FAILURE })
          : turn
      );
      ended(host, lead, at, outcome);

      model.turns.push(seq);
      (outcome === "succeeded" ? model.successes : model.failures).push(seq);

      const event: BusEvent = {
        created: at,
        data: { ...TERMINAL_DATA[outcome], sessionID: lead },
        type: `session.execution.${outcome}`,
      };

      model.terminal = event;

      if (told) {
        yield* act(emit(event));
      }
    });

  /** A plugin's note starts a turn now, unheard: the host promotes it and stamps the start with this millisecond. */
  const noted = Effect.gen(function* noting() {
    const id = SessionMessage.ID.create();

    model.busy = tick(host);
    model.promoted.set(id, model.busy);
    history().push({
      delivery: "steer",
      id,
      payload: { text: "A plugin's note." },
      sessionID: Session.ID.make(lead),
      time: { created: DateTime.makeUnsafe(yield* now) },
      type: "synthetic",
    });
    started(host, lead, yield* now);
  });

  /**
   * Within one millisecond, unheard: the turn under way (or a note's) succeeds, a note runs a whole turn, and another
   * note's turn begins. Each end lands a millisecond past the last, so the executing turn's start looks older than it.
   */
  const overrun = Effect.gen(function* overrunning() {
    if (!host.sessions.get(lead)?.executing) {
      yield* noted;
    }

    yield* settle("succeeded", false);
    yield* noted;
    yield* settle("succeeded", false);
    yield* noted;
  });

  const resume = () =>
    Effect.gen(function* resuming() {
      const plugin = yield* loader.live;
      const start = tick(host);
      const sent = host.attempts.length;
      const exit = yield* act(plugin.command(lead, "resume"));

      model.resumes.push({ end: tick(host), sent, start });

      if (Exit.isFailure(exit) && Cause.hasDies(exit.cause) && !host.fired) {
        return yield* violation(
          "a command fails only with a typed answer unless the host failed",
          "a typed refusal or success",
          Cause.pretty(exit.cause)
        );
      }
    });

  const arm = (fault: Fault, reloadOnHold = false) =>
    Effect.sync(() => {
      host.armed = fault;
      model.reloadOnHold = reloadOnHold;
    });

  /** Built per step, so each step gets fresh host IDs. */
  const steps = (): Record<Command, Effect.Effect<unknown, Violation>> => ({
    cancel: Effect.gen(function* cancel() {
      const item = host.queued.shift();

      if (item) {
        yield* act(
          emit({
            data: { inboxID: item.id, sessionID: lead },
            type: "session.inbox.cancelled",
          })
        );
      }
    }),
    crash: arm("crash"),
    deliver: promote(true),
    "deliver-again": promote(true).pipe(
      Effect.flatMap((item) =>
        item
          ? act(
              emit({
                data: { inboxID: item.id, sessionID: lead },
                type: "session.inbox.delivered",
              })
            )
          : Effect.void
      )
    ),
    "deliver-foreign": foreign({
      delivery: "queue",
      id: SessionMessage.ID.create(),
      payload: { text: "A plugin's note." },
      sessionID: Session.ID.make(lead),
      time: { created: DateTime.makeUnsafe(0) },
      type: "synthetic",
    }),
    "deliver-missed": promote(false),
    "deliver-unknown": act(
      emit({
        data: { inboxID: SessionMessage.ID.create(), sessionID: lead },
        type: "session.inbox.delivered",
      })
    ),
    edit: Effect.sync(() => {
      model.edits += 1;
      edit(fixture, model.edits);
    }),
    fail: settle("failed", true),
    "fail-missed": settle("failed", false),
    "fault-ack": arm("ack"),
    "fault-intent": arm("intent"),
    "fault-lost": arm("lost"),
    "fault-refuse": arm("refuse"),
    "fault-uncertain": arm("uncertain"),
    hold: arm("hold"),
    "hold-reload": arm("hold", true),
    interrupt: settle("interrupted", true),
    "interrupt-missed": settle("interrupted", false),
    overrun,
    reload: loader.load,
    render: render(),
    resume: resume(),
    succeed: settle("succeeded", true),
    "succeed-again": settle("succeeded", true).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          model.terminal ? act(emit(model.terminal)) : Effect.void
        )
      )
    ),
    "succeed-missed": settle("succeeded", false),
    sweep: act(loader.sweep),
    "user-prompt": foreign({
      delivery: "queue",
      id: SessionMessage.ID.create(),
      payload: { text: USER_TEXT },
      sessionID: Session.ID.make(lead),
      time: { created: DateTime.makeUnsafe(0) },
      type: "user",
    }).pipe(
      Effect.tap((seq) =>
        Effect.sync(() => {
          model.users.push(seq);
        })
      )
    ),
    "user-prompt-missed": userUnheard,
  });

  /** Every input sent since the last audit, against the host's record. */
  const audit = Effect.gen(function* auditing() {
    for (const [index, attempt] of host.attempts.entries()) {
      if (index < model.checked) {
        continue;
      }

      model.checked = index + 1;

      if (attempt.storedInbox !== attempt.id) {
        return yield* violation(
          "no send precedes its durable intent",
          `storage names ${attempt.id} before it is sent`,
          `storage named ${attempt.storedInbox ?? "no input"}`
        );
      }

      if (attempt.pendingEarlier.length) {
        return yield* violation(
          "no input is sent while an earlier one may still be queued",
          "no earlier Ship input queued",
          `still queued: ${attempt.pendingEarlier.join(", ")}`
        );
      }

      if (!attempt.automatic) {
        const window = model.resumes.find(
          ({ end, start }) => start < attempt.seq && attempt.seq < end
        );

        const sentBefore = window
          ? host.attempts
              .slice(window.sent, index)
              .filter(({ automatic }) => !automatic).length
          : 0;

        if (!window || sentBefore) {
          return yield* violation(
            "a command prompt is sent only by one resume",
            "one prompt per /directorate-ship resume",
            window ? "a second prompt" : "a prompt outside any resume"
          );
        }

        continue;
      }

      if (attempt.executing) {
        return yield* violation(
          "no automatic continuation is sent while the session executes a turn",
          "the session settled before Ship advanced",
          `${attempt.id} sent while a turn was executing`
        );
      }

      const earlier = host.attempts[index - 1];
      const promotedAt = earlier && model.promoted.get(earlier.id);

      if (!earlier || promotedAt === undefined) {
        return yield* violation(
          "an automatic input needs its predecessor delivered",
          "the previous Ship input promoted into the history",
          earlier
            ? `${earlier.id} never promoted (${earlier.accepted ? "queued" : "never queued"})`
            : "no previous Ship input"
        );
      }

      if (!model.successes.some((at) => at > promotedAt && at < attempt.seq)) {
        return yield* violation(
          "only a successful turn after the input's delivery advances Ship, once",
          `a successful turn after ${earlier.id} was promoted`,
          `${attempt.id} sent with none (rendered: ${model.rendered.has(earlier.id)})`
        );
      }

      const failure = model.failures.find(
        (at) => at > promotedAt && at < attempt.seq
      );

      if (failure !== undefined) {
        return yield* violation(
          "a failed or interrupted turn after the input's delivery stops Ship, told or not",
          `no automatic input after the turn that ended at ${failure}`,
          `${attempt.id} sent after it`
        );
      }

      const user = model.users.find(
        (at) => at > promotedAt && at < attempt.seq
      );

      if (user !== undefined) {
        return yield* violation(
          "an ordinary user prompt hands control back",
          "no automatic input after the user's prompt",
          `${attempt.id} sent after the user's prompt`
        );
      }
    }
  });

  /**
   * Once the plugin is told a turn ended, or sweeps, it has what the host recorded: an input of Ship's that the host
   * promoted, whose turn the host recorded as settled while the session is idle, no longer holds Ship waiting.
   */
  const progress = Effect.gen(function* progressing() {
    const record = host.storage.get(`${SHIP_KEY}${lead}`);
    const named = storedInboxOf(record);

    const promotedAt =
      named === undefined ? undefined : model.promoted.get(named);

    const last = model.turns.at(-1);

    if (
      promotedAt === undefined ||
      last === undefined ||
      last < promotedAt ||
      last < model.busy ||
      !isRunning(record)
    ) {
      return;
    }

    return yield* violation(
      "the host's record of a promoted input's settled turn moves Ship on",
      `Ship advanced or stopped after ${named}'s turn`,
      `still ${statusOf(record)} on ${named}`
    );
  });

  return Effect.gen(function* interpret() {
    for (const [index, command] of commands.entries()) {
      step = index;
      yield* TestClock.adjust("1 millis");
      host.fired = false;
      const warned = host.warnings.length;
      const exit = yield* Effect.exit(steps()[command]);

      if (host.crashed) {
        yield* loader.load;
      }

      yield* flush;

      if (Exit.isFailure(exit)) {
        return yield* Effect.failCause(exit.cause);
      }

      yield* audit;

      const stored = storedInboxOf(host.storage.get(`${SHIP_KEY}${lead}`));

      const forgotten = host.queued.find(
        ({ id }) => id !== stored && host.attempts.some((a) => a.id === id)
      );

      if (forgotten) {
        return yield* violation(
          "Ship keeps naming its input while the host still queues it",
          `storage names ${forgotten.id}`,
          `storage names ${stored ?? "no input"}`
        );
      }

      if (INFORMS.has(command) && !host.fired) {
        yield* progress;
      }

      const warnings = host.warnings.slice(warned);

      if (warnings.length && !host.fired) {
        return yield* violation(
          "the plugin warns only when the host failed",
          "no warning",
          warnings.join("\n")
        );
      }
    }

    return model;
  });
};

/** Runs `commands` from the seed on a fresh host, storage, and model, returning both. */
const run = (fixture: Fixture, commands: readonly Command[]) => {
  const host = reset(fixture);

  return virtual(
    host.warnings,
    Effect.gen(function* runCommands() {
      const loader = yield* plugins(host, fixture.state);
      yield* loader.load;

      const model = yield* interpreter(fixture, host, loader, commands).pipe(
        Effect.ensuring(loader.close)
      );

      return { host, model };
    })
  );
};

/** Picks from `table` by weight. A shrink moves toward the first entry. */
const weighted = <const A>(
  table: readonly [readonly [number, A], ...(readonly [number, A])[]]
) => {
  const total = table.reduce((sum, [weight]) => sum + weight, 0);

  return Arbitrary.schema(
    Schema.Int.check(Schema.isBetween({ maximum: total - 1, minimum: 0 }))
  ).pipe(
    Arbitrary.map((roll) => {
      let left = roll;

      for (const [weight, value] of table) {
        if (left < weight) {
          return value;
        }

        left -= weight;
      }

      return table[0][1];
    })
  );
};

/**
 * The parts of a turn, in order. A plain turn fills each with the command noted in `PLAIN`. A fault armed in `fault`
 * meets the resume's prompt when it sends one; one armed in `armed` meets the continuation the turn's end sends.
 */
type Slot =
  | "fault"
  | "early"
  | "deliver"
  | "render"
  | "noise"
  | "armed"
  | "end";

const PLAIN: Readonly<Record<Slot, readonly Command[]>> = {
  armed: [],
  deliver: ["deliver"],
  early: [],
  end: ["succeed"],
  fault: [],
  noise: [],
  render: ["render"],
};

/** What each perturbation puts in place of a plain turn's parts. */
const PERTURBATIONS = {
  cancel: { deliver: ["cancel"] },
  crash: { fault: ["crash"] },
  "crash-late": { armed: ["crash"] },
  "deliver-again": { deliver: ["deliver-again"] },
  "deliver-foreign": { noise: ["deliver-foreign"] },
  "deliver-missed": { deliver: ["deliver-missed"] },
  "deliver-skip": { deliver: [] },
  "deliver-unknown": { noise: ["deliver-unknown"] },
  "end-skip": { end: [] },
  fail: { end: ["fail"] },
  "fail-missed": { end: ["fail-missed", "succeed"] },
  "fail-missed-only": { end: ["fail-missed"] },
  "fault-ack": { fault: ["fault-ack"] },
  "fault-intent": { fault: ["fault-intent"] },
  "fault-intent-late": { armed: ["fault-intent"] },
  "fault-lost": { fault: ["fault-lost"] },
  "fault-refuse": { fault: ["fault-refuse"] },
  "fault-uncertain": { fault: ["fault-uncertain"] },
  "fault-uncertain-late": { armed: ["fault-uncertain"] },
  hold: { fault: ["hold"] },
  "hold-late": { armed: ["hold"] },
  "hold-reload": { fault: ["hold-reload"] },
  "hold-reload-late": { armed: ["hold-reload"] },
  interrupt: { end: ["interrupt"] },
  "interrupt-missed": { end: ["interrupt-missed", "succeed"] },
  none: {},
  overrun: { end: ["overrun", "sweep", "fail"] },
  "overrun-succeeds": { end: ["overrun", "sweep", "succeed"] },
  "render-early": { early: ["render"], render: [] },
  "render-skip": { render: [] },
  "succeed-again": { end: ["succeed-again"] },
  "succeed-missed": { end: ["succeed-missed"] },
  "user-prompt": { noise: ["user-prompt"] },
  "user-prompt-missed": { noise: ["user-prompt-missed"] },
} satisfies Record<string, Partial<Record<Slot, readonly Command[]>>>;

/** Where the turn's edit goes: before its delivery, or after the model request. */
const EDITS = {
  early: { early: ["edit"], late: [] },
  late: { early: [], late: ["edit"] },
  none: { early: [], late: [] },
} satisfies Record<string, Record<"early" | "late", readonly Command[]>>;

/** What follows the turn. */
const AFTER = {
  none: [],
  reload: ["reload"],
  "reload-sweep": ["reload", "sweep"],
  sweep: ["sweep"],
} satisfies Record<string, readonly Command[]>;

/** One turn: a plain one resumes (maybe), edits, delivers, renders, and succeeds; at most one part is perturbed. */
const TurnArbitrary = Arbitrary.all({
  edit: weighted([
    [25, "none"],
    [55, "early"],
    [20, "late"],
  ] as const),
  next: weighted([
    [75, "none"],
    [5, "reload"],
    [5, "sweep"],
    [15, "reload-sweep"],
  ] as const),
  perturb: weighted([
    [35, "none"],
    [4, "deliver-missed"],
    [4, "deliver-again"],
    [3, "deliver-skip"],
    [3, "render-early"],
    [3, "render-skip"],
    [4, "succeed-missed"],
    [4, "succeed-again"],
    [3, "end-skip"],
    [2, "fail"],
    [3, "fail-missed"],
    [2, "fail-missed-only"],
    [2, "interrupt"],
    [2, "interrupt-missed"],
    [2, "deliver-foreign"],
    [2, "deliver-unknown"],
    [2, "user-prompt"],
    [2, "user-prompt-missed"],
    [3, "overrun"],
    [2, "overrun-succeeds"],
    [3, "cancel"],
    [3, "fault-intent"],
    [3, "fault-refuse"],
    [3, "fault-lost"],
    [3, "fault-uncertain"],
    [3, "fault-ack"],
    [3, "crash"],
    [3, "hold"],
    [3, "hold-reload"],
    [2, "fault-intent-late"],
    [2, "fault-uncertain-late"],
    [2, "crash-late"],
    [3, "hold-late"],
    [3, "hold-reload-late"],
  ] as const),
  resume: weighted([
    [30, false],
    [70, true],
  ] as const),
});

type TurnOf<A> = A extends Arbitrary.Arbitrary<infer T> ? T : never;

type Turn = TurnOf<typeof TurnArbitrary>;

/** The host commands one turn expands to. */
const expand = ({ edit: changed, next, perturb, resume }: Turn) => {
  const slots = { ...PLAIN, ...PERTURBATIONS[perturb] };
  const edits = EDITS[changed];

  return [
    ...slots.fault,
    ...(resume ? (["resume"] as const) : []),
    ...edits.early,
    ...slots.early,
    ...slots.deliver,
    ...slots.render,
    ...slots.noise,
    ...edits.late,
    ...slots.armed,
    ...slots.end,
    ...AFTER[next],
  ];
};

let fixture: Fixture | undefined;

before(async () => {
  fixture = await runPromise(prepare());
});

after(() => {
  if (fixture) {
    dispose(fixture);
  }
});

const ready = () => {
  assert.ok(fixture, "the fixture was prepared");

  return fixture;
};

/** The property: every input Ship sends, in every generated run, keeps the handoff rules. */
const keepsHandoffRules = (turns: readonly Turn[]) =>
  run(ready(), turns.flatMap(expand)).pipe(Effect.as(true));

/**
 * CI runs a fixed seed. `SHIP_HANDOFF_REPLAY='<token>'` reruns exactly the failure a token reports;
 * `SHIP_HANDOFF_SEED` and `SHIP_HANDOFF_RUNS` explore further.
 */
const { SHIP_HANDOFF_REPLAY, SHIP_HANDOFF_RUNS, SHIP_HANDOFF_SEED } =
  process.env;

const options = SHIP_HANDOFF_REPLAY
  ? { replay: SHIP_HANDOFF_REPLAY }
  : {
      runs: Number(SHIP_HANDOFF_RUNS ?? 40),
      seed: SHIP_HANDOFF_SEED ?? 20_261_127,
    };

test(
  "every input Ship sends follows durable intent and a delivered, successful turn",
  { timeout: 120_000 },
  () =>
    runPromise(
      check(
        Arbitrary.array(TurnArbitrary, { maxLength: 4, minLength: 1 }),
        keepsHandoffRules,
        options
      ).pipe(Effect.asVoid)
    )
);

/** What a run left, from the host's side: inputs Ship sent, by kind, and the saved ship's status and named input. */
const outcome = ({ host }: { host: Host }) => {
  const record = host.storage.get(`${SHIP_KEY}${ready().lead}`);

  return {
    automatic: host.attempts.filter(({ automatic }) => automatic).length,
    manual: host.attempts.filter(({ automatic }) => !automatic).length,
    pending: storedInboxOf(record),
    status: statusOf(record),
  };
};

/** The user resumes, the command prompt is delivered, the tree changes, the model sees the history, and the turn succeeds. */
const PRODUCTIVE: readonly Command[] = [
  "resume",
  "deliver",
  "edit",
  "render",
  "succeed",
];

test("a proven successful turn advances Ship exactly once, and its continuation renders once delivered", () =>
  runPromise(
    Effect.gen(function* mustAdvanceOnce() {
      const advanced = yield* run(ready(), [...PRODUCTIVE, "succeed-again"]);
      const sent = advanced.host.attempts.at(-1);

      assert.deepEqual(outcome(advanced), {
        automatic: 1,
        manual: 1,
        pending: sent?.id,
        status: "waiting",
      });

      const rendered = yield* run(ready(), [
        ...PRODUCTIVE,
        "deliver",
        "render",
      ]);

      const marker = rendered.host.attempts.at(-1);

      assert.ok(marker?.automatic);
      assert.match(
        rendered.model.rendered.get(marker.id) ?? "",
        /re-check exactly seal/u
      );

      // The same turn on the reviewed tree makes no progress: Ship stops instead of sending.
      const unchanged = yield* run(ready(), [
        "resume",
        "deliver",
        "render",
        "succeed",
      ]);

      assert.deepEqual(outcome(unchanged), {
        automatic: 0,
        manual: 1,
        pending: undefined,
        status: "paused",
      });
    })
  ));

/**
 * Missed and duplicate callbacks, and faults around admission, with what each establishes. `safe` rows end with no
 * extra input; `resolved` rows advance once, or stop, on the host's record, in the live instance and after a reload
 * alike; a row that `needs` something cannot be settled from the host's record and stays put until it happens.
 */
const LEDGER: readonly {
  automatic: number;
  commands: readonly Command[];
  manual: number;
  name: string;
  status: string;
}[] = [
  {
    automatic: 1,
    commands: [
      "resume",
      "deliver-again",
      "edit",
      "render",
      "succeed",
      "succeed-again",
    ],
    manual: 1,
    name: "duplicate delivery and success callbacks: one advance (safe, resolved)",
    status: "waiting",
  },
  {
    automatic: 1,
    commands: [
      "resume",
      "deliver",
      "edit",
      "render",
      "succeed-missed",
      "sweep",
      "sweep",
    ],
    manual: 1,
    name: "missed success in the live instance: its own sweep advances once from the host's record (resolved)",
    status: "waiting",
  },
  {
    automatic: 1,
    commands: [
      "resume",
      "deliver",
      "edit",
      "render",
      "succeed-missed",
      "reload",
      "sweep",
    ],
    manual: 1,
    name: "missed success, then reload and sweep: one advance from the host's record (resolved)",
    status: "waiting",
  },
  {
    automatic: 1,
    commands: [
      "resume",
      "edit",
      "deliver-missed",
      "render",
      "succeed",
      "succeed-again",
    ],
    manual: 1,
    name: "missed delivery, told success: the history proves the delivery, and Ship advances once live (resolved)",
    status: "waiting",
  },
  {
    automatic: 0,
    commands: ["resume", "edit", "render", "succeed", "sweep"],
    manual: 1,
    name: "a success while the input is still queued: nothing proves the delivery, so Ship waits (safe)",
    status: "waiting",
  },
  {
    automatic: 1,
    commands: ["resume", "edit", "deliver-missed", "succeed-missed", "sweep"],
    manual: 1,
    name: "missed delivery and success in the live instance: its sweep advances once (resolved)",
    status: "waiting",
  },
  {
    automatic: 1,
    commands: [
      "resume",
      "edit",
      "deliver-missed",
      "succeed-missed",
      "reload",
      "sweep",
    ],
    manual: 1,
    name: "missed delivery and success, then reload and sweep: one advance (resolved)",
    status: "waiting",
  },
  {
    automatic: 2,
    commands: [...PRODUCTIVE, "deliver-missed", "render", "edit", "succeed"],
    manual: 1,
    name: "missed delivery of a rendered continuation, told success: one more advance live (resolved)",
    status: "waiting",
  },
  {
    automatic: 2,
    commands: [
      ...PRODUCTIVE,
      "deliver-missed",
      "render",
      "edit",
      "succeed-missed",
      "reload",
      "sweep",
    ],
    manual: 1,
    name: "missed delivery of a rendered continuation and its success, reload and sweep: one more advance (resolved)",
    status: "waiting",
  },
  {
    automatic: 0,
    commands: ["resume", "deliver", "edit", "render", "fail-missed", "succeed"],
    manual: 1,
    name: "missed failure, then a told success: the history shows the failure, and Ship stops live (resolved)",
    status: "paused",
  },
  {
    automatic: 0,
    commands: [
      "resume",
      "deliver",
      "edit",
      "render",
      "fail-missed",
      "succeed-missed",
      "reload",
      "sweep",
    ],
    manual: 1,
    name: "missed failure and success, then reload and sweep: Ship stops (resolved)",
    status: "paused",
  },
  {
    automatic: 0,
    commands: [
      "resume",
      "deliver",
      "edit",
      "render",
      "user-prompt-missed",
      "succeed",
    ],
    manual: 1,
    name: "an ordinary user prompt delivered unseen during the turn: Ship yields on the told success (safe)",
    status: "paused",
  },
  {
    automatic: 1,
    commands: [
      "resume",
      "deliver",
      "edit",
      "render",
      "fault-uncertain",
      "succeed",
      "reload",
      "sweep",
      "resume",
    ],
    manual: 1,
    name: "admission failed after queueing: paused, never re-sent, resume refused while queued (safe; needs delivery or the user)",
    status: "paused",
  },
  {
    automatic: 1,
    commands: [
      "resume",
      "deliver",
      "edit",
      "render",
      "fault-uncertain",
      "succeed",
      "deliver-missed",
      "resume",
    ],
    manual: 2,
    name: "admission failed after queueing; the history shows it delivered unseen: resume proceeds (resolved)",
    status: "waiting",
  },
  {
    automatic: 1,
    commands: [
      "resume",
      "deliver",
      "edit",
      "render",
      "fault-uncertain",
      "succeed",
      "cancel",
      "resume",
    ],
    manual: 2,
    name: "admission failed after queueing, then the user cancels it: resume sends again (resolved by the user)",
    status: "waiting",
  },
  {
    automatic: 1,
    commands: [
      "resume",
      "deliver",
      "edit",
      "render",
      "crash",
      "succeed",
      "sweep",
    ],
    manual: 1,
    name: "process lost after admission, before acknowledgment; marker still queued: not re-sent (safe; needs delivery or the user)",
    status: "paused",
  },
  {
    automatic: 2,
    commands: [
      "resume",
      "deliver",
      "edit",
      "render",
      "crash",
      "succeed",
      "edit",
      "deliver-missed",
      "succeed-missed",
      "sweep",
    ],
    manual: 1,
    name: "process lost after admission; the marker ran and succeeded meanwhile: recovery confirms it and advances once (resolved)",
    status: "waiting",
  },
  {
    automatic: 0,
    commands: [
      "resume",
      "deliver",
      "edit",
      "render",
      "fault-intent",
      "succeed",
      "resume",
    ],
    manual: 2,
    name: "intent write failed: nothing sent, nothing named as queued, so resume proceeds (resolved)",
    status: "waiting",
  },
  {
    automatic: 1,
    commands: ["resume", "deliver", "edit", "render", "fault-ack", "succeed"],
    manual: 1,
    name: "acknowledgment write failed after the host accepted the input: Ship waits on it instead of pausing (resolved)",
    status: "waiting",
  },
  {
    automatic: 0,
    commands: ["resume", "deliver", "edit", "render", "user-prompt", "succeed"],
    manual: 1,
    name: "an ordinary user prompt delivered during the turn: Ship yields (safe)",
    status: "paused",
  },
];

for (const row of LEDGER) {
  test(`ledger: ${row.name}`, () =>
    runPromise(
      Effect.gen(function* ledger() {
        const { automatic, manual, status } = outcome(
          yield* run(ready(), row.commands)
        );

        assert.deepEqual(
          { automatic, manual, status },
          { automatic: row.automatic, manual: row.manual, status: row.status }
        );
      })
    ));
}
