// Parses Bun's JUnit XML report and validates stdout/stderr for the negative controls: one Reported entry per
// registered test, with the innermost failure's first line, where in a test file it was thrown, and a property
// suite's replay token.
import { Predicate, Schema } from "effect";

/** One registered test's result, as parsed from Bun's JUnit report. */
export const ReportedSchema = Schema.Struct({
  assertionId: Schema.optional(Schema.String),
  detail: Schema.String,
  failure: Schema.optional(Schema.String),
  file: Schema.optional(Schema.String),
  replay: Schema.optional(Schema.String),
  status: Schema.Literals([
    "passed",
    "failed",
    "timeout",
    "watchdog",
    "skipped",
    "invalid",
  ]),
  title: Schema.String,
});

export type Reported = typeof ReportedSchema.Type;

const BANNER =
  /^bun test v\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?(?:\+[\da-zA-Z.-]+)? \([\da-fA-F]+\)\n/u;

const CLEAN_PASS_STDERR =
  /^\n \d+ pass\n(?:\s+\d+ skip\n)?(?:\s+\d+ filtered out\n)? 0 fail\n(?:\s+\d+ expect\(\) calls\n)?Ran \d+ tests? across \d+ files?\. \[\d+(?:\.\d+)?m?s\]\n$/u;

const REPLAY =
  /replay: check\(arbitrary, property, \{ replay: (?<token>.*) \}\)/u;

export const stableId = /^[a-z][a-z0-9-]*$/u;

const caseMarker = /(?:^| )\[case:(?<id>[a-z][a-z0-9-]*)\] /u;
const assertionMarker = /^\[assert:(?<id>[a-z][a-z0-9-]*)\] /u;

export const caseIdOf = (title: string) =>
  caseMarker.exec(title)?.groups?.["id"];

export const assertionIdOf = (message: string) =>
  assertionMarker.exec(message)?.groups?.["id"];

/** Bun prints a finished case immediately, even if an afterAll hook never returns. */
export const assertionsBeforeTeardown = (stderr: string) => {
  const completed = new Map<string, string>();
  const reports = /(?<body>[\s\S]*?)^\(fail\) (?<title>[^\r\n]+)\r?$/gmu;

  for (const report of stderr.matchAll(reports)) {
    const { body = "", title = "" } = report.groups ?? {};
    const caseId = caseIdOf(title);

    const failure =
      /^AssertionError(?: \[[^\]]+\])?: (?<message>[^\r\n]+)/mu.exec(body)
        ?.groups?.["message"];

    const assertionId =
      failure === undefined ? undefined : assertionIdOf(failure);

    if (caseId !== undefined && assertionId !== undefined) {
      completed.set(caseId, assertionId);
    }
  }

  return completed;
};

const FRAME = /\btest[/\\](?<file>[\w./\\-]+\.ts):(?<line>\d+)/u;

const XML_ENTITY = /&(?:amp|lt|gt|quot|apos|#x[\da-fA-F]+|#\d+);/gu;

const unescapeXml = (text: string) =>
  text.replaceAll(XML_ENTITY, (entity) => {
    switch (entity) {
      case "&amp;": {
        return "&";
      }

      case "&lt;": {
        return "<";
      }

      case "&gt;": {
        return ">";
      }

      case "&quot;": {
        return '"';
      }

      case "&apos;": {
        return "'";
      }

      default: {
        const code = entity.startsWith("&#x")
          ? Number.parseInt(entity.slice(3, -1), 16)
          : Math.trunc(Number(entity.slice(2, -1)));

        return Number.isNaN(code) ? entity : String.fromCodePoint(code);
      }
    }
  });

const readAttr = (attrs: string, name: string): string | undefined => {
  const match = new RegExp(`\\b${name}="(?<val>[^"]*)"`, "u").exec(attrs);

  return match?.groups?.["val"] === undefined
    ? undefined
    : unescapeXml(match.groups["val"]);
};

const extractDetail = (message: string, body: string) => {
  const lines = message.split("\n");

  const first =
    lines.find((line) => line.startsWith("Failure: ")) ??
    lines.find((line) => line.trim() !== "") ??
    "";

  const frame = FRAME.exec(body)?.groups;
  const frameFile = frame?.["file"]?.replaceAll("\\", "/");

  const location =
    frame && frameFile !== undefined
      ? ` (test/${frameFile}:${frame["line"]})`
      : "";

  const tokenMatch = REPLAY.exec(`${message}\n${body}`)?.groups?.["token"];
  let replay = tokenMatch;

  if (tokenMatch?.startsWith('"') === true) {
    const parsed: unknown = JSON.parse(tokenMatch);

    if (Predicate.isString(parsed)) {
      replay = parsed;
    }
  }

  return {
    detail: `${first.slice(0, 300)}${location}` || "unidentified test failure",
    replay,
  };
};

const REGISTRATION =
  /<testsuite\b(?<suite>[^>]*)>|<\/testsuite>|<testcase\b(?<attrs>[^>]*?)(?:\/>|>(?<body>[\s\S]*?)<\/testcase>)/gu;

const FAILURE =
  /<failure\b(?<attrs>[^>]*?)(?:\/>|>(?<body>[\s\S]*?)<\/failure>)/u;

const expectedFailureText = (
  type: string,
  message: string,
  body: string
): string | undefined => {
  if (message === "An error occurred in Effect.tryPromise") {
    // The first nested exception is the cause; subsequent ones may be from teardown.
    const nested = body.replace(
      /^Error: An error occurred in Effect\.tryPromise\n/u,
      ""
    );

    const cause = /^(?<type>[A-Za-z]*Error): (?<message>[^\r\n]+)/mu.exec(
      nested
    )?.groups;

    return cause?.["type"] === "AssertionError" ? cause["message"] : undefined;
  }

  if (type === "AssertionError" || type === "Error") {
    return message;
  }

  return undefined;
};

const reportedWatchdog = (type: string, message: string, body: string) =>
  type === "HarnessWatchdogError"
    ? message
    : /^HarnessWatchdogError: (?<message>Harness watchdog \[[^\r\n]+)/mu.exec(
        body
      )?.groups?.["message"];

const reportedAssertionId = (
  type: string,
  message: string,
  failure: string | undefined
) =>
  failure !== undefined &&
  (type === "AssertionError" ||
    message === "An error occurred in Effect.tryPromise")
    ? assertionIdOf(failure)
    : undefined;

const parseTestCase = (
  attrs: string,
  body: string,
  suites: readonly string[],
  selected: (title: string) => boolean
): Reported | undefined => {
  const file = readAttr(attrs, "file")?.replaceAll("\\", "/");
  // The outermost suite is the file, not a describe block. Bun's -t matches the
  // remaining suite names followed by the test name, separated by spaces.
  const title = [...suites.slice(1), readAttr(attrs, "name") ?? ""].join(" ");
  const skipped = /<skipped\b/u.test(body);

  // Bun writes filtered-out tests as <skipped /> when `-t` is passed; only include matched guards.
  if (skipped && !selected(title)) {
    return undefined;
  }

  if (skipped) {
    return ReportedSchema.make({
      detail: "skip/todo",
      file,
      status: "skipped",
      title,
    });
  }

  const reportedFailure = FAILURE.exec(body);

  if (reportedFailure === null) {
    return ReportedSchema.make({ detail: "", file, status: "passed", title });
  }

  const failAttrs = reportedFailure.groups?.["attrs"] ?? "";
  const failType = readAttr(failAttrs, "type") ?? "";
  const failMessage = readAttr(failAttrs, "message") ?? "";
  const failBody = unescapeXml(reportedFailure.groups?.["body"] ?? "");

  if (failType === "TimeoutError" || failMessage === "test timed out") {
    return ReportedSchema.make({
      detail: failMessage || "test timed out",
      file,
      status: "timeout",
      title,
    });
  }

  const watchdog = reportedWatchdog(failType, failMessage, failBody);

  if (watchdog !== undefined) {
    return ReportedSchema.make({
      detail: watchdog,
      file,
      status: "watchdog",
      title,
    });
  }

  const failure = expectedFailureText(failType, failMessage, failBody);

  const { detail, replay } = extractDetail(failure ?? failMessage, failBody);

  const assertionId = reportedAssertionId(failType, failMessage, failure);

  return ReportedSchema.make({
    assertionId,
    detail,
    failure,
    file,
    replay,
    status: "failed",
    title,
  });
};

const checkUnexpectedStderr = (
  stderr: string,
  hasFailures: boolean
): string | undefined => {
  if (!hasFailures) {
    if (
      !CLEAN_PASS_STDERR.test(stderr) &&
      !/error: regex .* matched 0 tests/u.test(stderr)
    ) {
      return stderr;
    }

    return undefined;
  }

  // Bun starts the failure report with a test file header. A leading newline
  // alone is not evidence that an earlier diagnostic came from the runner.
  const header = /\n(?:[^\r\n]*[/\\])?[\w.-]+\.[cm]?tsx?:\n/u.exec(stderr);

  if (header?.index !== 0) {
    return stderr.slice(0, header?.index);
  }

  return undefined;
};

export interface ParsedBunReport {
  readonly complete: boolean;
  readonly tests: readonly Reported[];
  readonly unexpectedStderr: string | undefined;
  readonly unexpectedStdout: string | undefined;
}

export const parseBunReport = ({
  selected,
  junit,
  stderr,
  stdout,
}: {
  readonly selected: (title: string) => boolean;
  readonly junit: string | undefined;
  readonly stderr: string;
  readonly stdout: string;
}): ParsedBunReport => {
  const banner = BANNER.exec(stdout)?.[0];

  const extraStdout =
    banner === undefined ? stdout : stdout.slice(banner.length);

  const unexpectedStdout = extraStdout === "" ? undefined : extraStdout;

  const complete = junit !== undefined && junit.includes("</testsuites>");
  const tests: Reported[] = [];

  if (complete) {
    const suites: string[] = [];

    for (const match of junit.matchAll(REGISTRATION)) {
      const { attrs, body, suite } = match.groups ?? {};

      if (suite !== undefined) {
        suites.push(readAttr(suite, "name") ?? "");
        continue;
      }

      if (attrs === undefined) {
        suites.pop();
        continue;
      }

      const parsed = parseTestCase(attrs, body ?? "", suites, selected);

      if (parsed !== undefined) {
        tests.push(parsed);
      }
    }
  }

  const hasFailures = tests.some(
    ({ status }) =>
      status === "failed" || status === "timeout" || status === "watchdog"
  );

  const unexpectedStderr = complete
    ? checkUnexpectedStderr(stderr, hasFailures)
    : undefined;

  return {
    complete,
    tests,
    unexpectedStderr,
    unexpectedStdout,
  };
};
