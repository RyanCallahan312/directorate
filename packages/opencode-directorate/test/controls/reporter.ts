// A node:test reporter for the negative controls: one JSON line per top-level test, with the innermost failure's first
// line, where in a test file it was thrown, and a property suite's replay token.
import type { TestEvent } from "node:test/reporters";
import { inspect } from "node:util";

import { Option, Predicate, Schema } from "effect";

import { diagnosticLine } from "../ci/node-diagnostic.ts";

/** One top-level test's result, as the reporter prints it and the runner reads it back. */
export const ReportedSchema = Schema.Struct({
  detail: Schema.String,
  file: Schema.optional(Schema.String),
  replay: Schema.optional(Schema.String),
  status: Schema.Literals([
    "passed",
    "failed",
    "timeout",
    "skipped",
    "invalid",
  ]),
  title: Schema.String,
});

export type Reported = typeof ReportedSchema.Type;

/** The line the reporter prints for one test. */
export const ReportLineSchema = Schema.fromJsonString(
  Schema.Struct({ reported: ReportedSchema })
);

export const reportComplete = '{"controlsReportComplete":true}';

/** What node:test hands a reporter for each event this one reads. */
const TestEventSchema = Schema.Struct({
  data: Schema.Struct({
    details: Schema.optional(
      Schema.Struct({ error: Schema.optional(Schema.Unknown) })
    ),
    file: Schema.optional(Schema.String),
    name: Schema.String,
    nesting: Schema.Finite,
    skip: Schema.optional(Schema.Union([Schema.Boolean, Schema.String])),
    todo: Schema.optional(Schema.Union([Schema.Boolean, Schema.String])),
  }),
  type: Schema.String,
});

/** The parts of a thrown error the report reads: an assertion's comparison, and the cause it wraps. */
const FailureSchema = Schema.Struct({
  actual: Schema.optional(Schema.Unknown),
  cause: Schema.optional(Schema.Unknown),
  expected: Schema.optional(Schema.Unknown),
  failureType: Schema.optional(Schema.String),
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

const reportOf = (
  event: typeof TestEventSchema.Type,
  nestedTimeout: Failure | undefined
) => {
  const passed = event.type === "test:pass";

  if ((!passed && event.type !== "test:fail") || event.data.nesting !== 0) {
    return Option.none<Reported>();
  }

  const directive = [event.data.skip, event.data.todo].find(
    (value) => value !== undefined && value !== false
  );

  const error =
    nestedTimeout ??
    Option.getOrUndefined(decodeFailure(event.data.details?.error));

  const status = (() => {
    if (directive !== undefined) {
      return "skipped";
    }

    if (error?.failureType === "testTimeoutFailure") {
      return "timeout";
    }

    if (passed) {
      return "passed";
    }

    return error?.failureType === "testCodeFailure" ? "failed" : "invalid";
  })();

  const evidence = error === undefined ? undefined : describe(error);

  return Option.some(
    ReportedSchema.make({
      detail:
        status === "skipped"
          ? `skip/todo${Predicate.isString(directive) ? `: ${directive}` : ""}`
          : evidence?.detail || (passed ? "" : "unidentified test failure"),
      file: event.data.file,
      replay: evidence?.replay,
      status,
      title: event.data.name,
    })
  );
};

export default async function* reporter(source: AsyncIterable<TestEvent>) {
  let nestedTimeout: Failure | undefined;

  for await (const raw of source) {
    const diagnostic = diagnosticLine(raw);

    if (diagnostic !== null) {
      yield diagnostic;
    }

    if (raw.type === "test:fail" && raw.data.nesting > 0) {
      const failure = Option.getOrUndefined(
        decodeFailure(raw.data.details.error)
      );

      if (failure?.failureType === "testTimeoutFailure") {
        // Node reports the children before their top-level test, which can fail for a different reason.
        nestedTimeout = failure;
      }
    }

    const event = decodeEvent(raw);

    if (Option.isSome(event)) {
      const reported = reportOf(event.value, nestedTimeout);

      if (Option.isSome(reported)) {
        nestedTimeout = undefined;
        yield `${JSON.stringify({ reported: reported.value })}\n`;
      }
    }
  }

  yield `${reportComplete}\n`;
}
