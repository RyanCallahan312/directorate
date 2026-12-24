import { Arbitrary, Schema } from "effect";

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

export type Command = (typeof COMMANDS)[number];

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

export type Turn = TurnOf<typeof TurnArbitrary>;

export const shipTurns = Arbitrary.array(TurnArbitrary, {
  maxLength: 4,
  minLength: 1,
});

/** The host commands one turn expands to. */
export const expand = ({ edit: changed, next, perturb, resume }: Turn) => {
  const slots = { ...PLAIN, ...PERTURBATIONS[perturb] };
  const edits = EDITS[changed];

  const resumeItems = resume ? (["resume"] as const) : [];

  return [
    ...slots.fault,
    ...resumeItems,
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
