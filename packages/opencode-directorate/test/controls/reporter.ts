// A node:test reporter for the negative controls: one JSON line per top-level test, with the innermost failure's first
// line, where in a test file it was thrown, and a property suite's replay token.
import { inspect } from "node:util";

import { Option, Predicate, Schema } from "effect";

/** One top-level test's result, as the reporter prints it and the runner reads it back. */
export const ReportedSchema = Schema.Struct({
  detail: Schema.String,
  passed: Schema.Boolean,
  replay: Schema.optional(Schema.String),
  title: Schema.String,
});

export type Reported = typeof ReportedSchema.Type;

/** The line the reporter prints for one test. */
export const ReportLineSchema = Schema.fromJsonString(
  Schema.Struct({ reported: ReportedSchema })
);

/** What node:test hands a reporter for each event this one reads. */
const TestEventSchema = Schema.Struct({
  data: Schema.Struct({
    details: Schema.optional(
      Schema.Struct({ error: Schema.optional(Schema.Unknown) })
    ),
    name: Schema.String,
    nesting: Schema.Finite,
  }),
  type: Schema.String,
});

/** The parts of a thrown error the report reads: an assertion's comparison, and the cause it wraps. */
const FailureSchema = Schema.Struct({
  actual: Schema.optional(Schema.Unknown),
  cause: Schema.optional(Schema.Unknown),
  expected: Schema.optional(Schema.Unknown),
  generatedMessage: Schema.optional(Schema.Boolean),
  message: Schema.optional(Schema.String),
  operator: Schema.optional(Schema.String),
  stack: Schema.optional(Schema.String),
});

type Failure = typeof FailureSchema.Type;

const decodeFailure = Schema.decodeUnknownOption(FailureSchema);

const decodeEvent = Schema.decodeUnknownOption(TestEventSchema);

const REPLAY =
  /replay: check\(arbitrary, property, \{ replay: (?<token>.*) \}\)/u;

const FRAME = /\/test\/(?<file>[\w.-]+\.ts):(?<line>\d+)/u;

/** The failure and every cause under it, outermost first. */
const chain = (failure: Failure): Failure[] =>
  Option.match(decodeFailure(failure.cause), {
    onNone: () => [failure],
    onSome: (cause) => [failure, ...chain(cause)],
  });

const shown = (value: Failure["actual"]) =>
  inspect(value, { breakLength: Infinity, depth: 2 });

/** The first line of the innermost failure's message; a generated assertion message says what it compared. */
const messageOf = (failure: Failure) => {
  if (failure.generatedMessage === true) {
    return `${failure.operator ?? "assert"}: actual ${shown(failure.actual)}, expected ${shown(failure.expected)}`;
  }

  const lines = (failure.message ?? "").split("\n");

  // A falsified property names what it broke on its `Failure:` line.
  return (
    lines.find((line) => line.startsWith("Failure: ")) ??
    lines.find((line) => line.trim() !== "") ??
    ""
  );
};

/** Where in a test file the innermost failure that names one was thrown. */
const where = (failures: readonly Failure[]) => {
  for (const failure of failures.toReversed()) {
    const frame = FRAME.exec(failure.stack ?? "")?.groups;

    if (frame) {
      return ` (test/${frame.file}:${frame.line})`;
    }
  }

  return "";
};

/** A replay token, which the property report quotes as JSON when it is a string. */
const tokenOf = (failures: readonly Failure[]) => {
  const token = failures
    .map((failure) => REPLAY.exec(failure.message ?? "")?.groups?.token)
    .find(Predicate.isNotUndefined);

  if (token?.startsWith('"') !== true) {
    return token;
  }

  const unquoted: unknown = JSON.parse(token);

  return Predicate.isString(unquoted) ? unquoted : token;
};

const describe = (failure: Failure) => {
  const failures = chain(failure);
  const innermost = failures.at(-1) ?? failure;

  return {
    detail: `${messageOf(innermost).slice(0, 300)}${where(failures)}`,
    replay: tokenOf(failures),
  };
};

const reportOf = (event: typeof TestEventSchema.Type) => {
  const passed = event.type === "test:pass";

  if ((!passed && event.type !== "test:fail") || event.data.nesting !== 0) {
    return Option.none<Reported>();
  }

  const failure = passed
    ? { detail: "", replay: undefined }
    : Option.match(decodeFailure(event.data.details?.error), {
        onNone: () => ({ detail: "failed", replay: undefined }),
        onSome: describe,
      });

  return Option.some(
    ReportedSchema.make({
      detail: failure.detail,
      passed,
      replay: failure.replay,
      title: event.data.name,
    })
  );
};

export default async function* reporter(source: AsyncIterable<object>) {
  for await (const raw of source) {
    const reported = Option.flatMap(decodeEvent(raw), reportOf);

    if (Option.isSome(reported)) {
      yield `${JSON.stringify({ reported: reported.value })}\n`;
    }
  }
}
