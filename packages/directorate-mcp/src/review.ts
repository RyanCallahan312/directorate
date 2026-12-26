import { Duration, Effect, Option, Schedule, Schema, Stream } from "effect";
import type { Path } from "effect";

import {
  isAssistantMessage,
  isIdleMessage,
  isOpenCodeFailure,
  isSucceeded,
  messageText,
  SessionIdSchema,
} from "#opencode.ts";
import type { Message, OpenCode, SessionId } from "#opencode.ts";

export const REVIEW_COMMAND = "directorate-review";

const ReviewCursorSchema = Schema.Struct({
  after: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        "Previous message ID returned with a session. Copy it exactly when resuming a follow-up, without a request, to exclude the previous reply.",
    })
  ),
  session: SessionIdSchema,
});

type ReviewCursor = typeof ReviewCursorSchema.Type;

const reviewCursor = (session: SessionId, after?: string): ReviewCursor =>
  after === undefined ? { session } : { after, session };

export const ReviewInputSchema = Schema.Struct({
  directory: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Absolute path of the Git repository or worktree to review. Required to start a review.",
    })
  ),
  request: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "What to review, in plain language, as typed after /directorate-review: the target, a focus, a named profile (built-ins: iterate, standard, deep-audit), one model or a panel. May start with --profile <name>, --scope staged|unstaged|local|committed|branch|repository|name and filters (--path, --exclude, --include-untracked), --since-last-review for a fresh comparison, or --recheck (optionally a seal id) to re-check a Directive after fixes. When the user names no profile, preserve their intent so the Liaison can match it to configured descriptions. Omit the entire request for configured defaults.",
    })
  ),
  session: Schema.optionalKey(
    SessionIdSchema.annotate({
      description:
        "OpenCode session named by an earlier call. To keep waiting, include after whenever returned. With request, it sends the request to that session: an answer to its question, or --recheck.",
    })
  ),
  after: ReviewCursorSchema.fields.after,
});

export class ReviewFinished extends Schema.TaggedClass<
  ReviewFinished,
  { readonly brand: unique symbol }
>()("ReviewFinished", { reply: Schema.String, session: SessionIdSchema }) {}

export class ReviewRunning extends Schema.TaggedClass<
  ReviewRunning,
  { readonly brand: unique symbol }
>()("ReviewRunning", ReviewCursorSchema.fields) {}

export const ReviewStatusSchema = Schema.Union([
  ReviewFinished,
  ReviewRunning,
]).pipe(Schema.toTaggedUnion("_tag"));

export class InvalidReviewRequest extends Schema.TaggedError<
  InvalidReviewRequest,
  { readonly brand: unique symbol }
>()("InvalidReviewRequest", { message: Schema.String }) {}

/** The review's session ended in failure, or with nothing to relay. `reply` is what it said before that. */
export class ReviewFailed extends Schema.TaggedError<
  ReviewFailed,
  { readonly brand: unique symbol }
>()("ReviewFailed", {
  message: Schema.String,
  reply: Schema.String,
  session: SessionIdSchema,
}) {}

/** OpenCode stopped answering during admission or observation. The review may still be running. */
export class ReviewUnobserved extends Schema.TaggedError<
  ReviewUnobserved,
  { readonly brand: unique symbol }
>()("ReviewUnobserved", {
  ...ReviewCursorSchema.fields,
  message: Schema.String,
}) {}

/** How long one call lasts, admission included. Allow at least 300 seconds in the client. */
export const WAIT = Duration.minutes(4);

export const POLL = Duration.seconds(5);

const DEFAULT_REQUEST = "Use the configured defaults.";

const NO_ANSWER =
  "This review was requested through a non-interactive tool call, so no one can answer here. Do not guess: end your reply with the question and its options so the caller can answer in a follow-up /directorate-review request.";

const TREE_CONCURRENCY = 4;

const isBlank = (text: string | undefined) =>
  text === undefined || text.trim() === "";

const replyOf = (exchange: readonly Message[]) =>
  exchange
    .toReversed()
    .flatMap((message) =>
      isAssistantMessage(message) ? [messageText(message)] : []
    )
    .filter((text) => text !== "")
    .join("\n\n");

/**
 * Builds the review operation over one OpenCode server. It sends `/directorate-review`, or rejoins a review an
 * earlier call started, and waits for the reply. A review that outlasts {@link WAIT} keeps running in OpenCode
 * and is reported as still running.
 */
export const reviewer = (
  opencode: OpenCode["Service"],
  path: Path.Path,
  sessionTitle: string
) => {
  const sessionTree = Effect.fn("Review.sessionTree")(function* sessionTree(
    root: SessionId
  ) {
    const tree = [root];
    let level = [root];

    while (level.length > 0) {
      const children = yield* Effect.forEach(level, opencode.childSessions, {
        concurrency: TREE_CONCURRENCY,
      });

      level = children.flat();

      for (const child of level) {
        tree.push(child);
      }
    }

    return tree;
  });

  // Why: a subagent blocked on a question nobody sees would hold the review open until its budget ran out.
  const declineQuestions = Effect.fn("Review.declineQuestions")(
    function* declineQuestions(directory: string, askers: ReadonlySet<string>) {
      const forms = yield* opencode.openForms(directory);

      yield* Effect.forEach(
        forms.filter((form) => askers.has(form.sessionID)),
        (form) => opencode.declineForm(form.sessionID, form.id, NO_ANSWER),
        { concurrency: 1, discard: true }
      );
    }
  );

  // Invariant: work moves from a job to its owner's inbox to a running session, so reading in that order cannot miss it.
  const quiet = Effect.fn("Review.quiet")(function* quiet(
    session: SessionId,
    directory: string
  ) {
    const jobs = yield* opencode.backgroundJobs(session);

    yield* declineQuestions(
      directory,
      new Set([
        session,
        ...jobs.flatMap((job) =>
          job.childSessionID === undefined ? [] : [job.childSessionID]
        ),
      ])
    );

    if (jobs.length > 0) {
      return false;
    }

    if ((yield* opencode.runningSessions()).has(session)) {
      return false;
    }

    const tree = yield* sessionTree(session);

    const queued = yield* Effect.forEach(tree, opencode.queuedInputs, {
      concurrency: TREE_CONCURRENCY,
    });

    const running = yield* opencode.runningSessions();

    return (
      queued.every((count) => count === 0) &&
      tree.every((member) => !running.has(member))
    );
  });

  const followUpCursor = Effect.fn("Review.followUpCursor")(
    function* followUpCursor(session: SessionId) {
      const newest = yield* Stream.runHead(opencode.latestExchange(session));

      return reviewCursor(session, Option.getOrUndefined(newest)?.id);
    }
  );

  // Why: a command may have been admitted even if the CLI did not answer. Rejoin its session rather than resending it.
  const sendRequest = (cursor: ReviewCursor, request: string) =>
    opencode
      .runCommand(cursor.session, REVIEW_COMMAND, request)
      .pipe(
        Effect.catchTag("OpenCodeUnavailable", (failure) =>
          Effect.fail(
            new ReviewUnobserved({ ...cursor, message: failure.message })
          )
        )
      );

  const admit = Effect.fn("Review.admit")(function* admit(
    input: typeof ReviewInputSchema.Type
  ) {
    const { after, directory, request, session } = input;

    if (after !== undefined && (session === undefined || !isBlank(request))) {
      return yield* new InvalidReviewRequest({
        message:
          "Pass after only with a session and no request to resume a follow-up.",
      });
    }

    if (session !== undefined) {
      const { location } = yield* opencode.session(session);

      if (request === undefined || isBlank(request)) {
        return {
          cursor: reviewCursor(session, after),
          directory: location.directory,
        };
      }

      const cursor = yield* followUpCursor(session);
      yield* sendRequest(cursor, request);

      return { cursor, directory: location.directory };
    }

    if (directory === undefined || !path.isAbsolute(directory)) {
      return yield* new InvalidReviewRequest({
        message:
          "Pass directory: the absolute path of the Git repository or worktree to review.",
      });
    }

    const created = yield* opencode.createSession(directory, sessionTitle);
    const cursor = reviewCursor(created.id);

    yield* sendRequest(
      cursor,
      request === undefined || isBlank(request) ? DEFAULT_REQUEST : request
    );

    return { cursor, directory: created.location.directory };
  });

  const observe = Effect.fn("Review.observe")(function* observe(
    { cursor, directory }: Effect.Success<ReturnType<typeof admit>>,
    resuming: boolean
  ) {
    const { after, session } = cursor;

    if (!(yield* quiet(session, directory))) {
      return Option.none();
    }

    const exchange = yield* Stream.runCollect(opencode.latestExchange(session));
    const [newest] = exchange;

    if (newest === undefined) {
      return yield* new ReviewFailed({
        message: "its session never received the review request",
        reply: "",
        session,
      });
    }

    if (!isIdleMessage(newest)) {
      return Option.none();
    }

    // Why: a second idle marker in the previous exchange is not a new answer.
    if (
      after !== undefined &&
      exchange.some((message) => message.id === after)
    ) {
      if (resuming) {
        return yield* new ReviewFailed({
          message:
            "the session is idle with no new follow-up exchange; check in OpenCode whether the command was received before retrying",
          reply: "",
          session,
        });
      }

      return Option.none();
    }

    const reply = replyOf(exchange);

    if (!isSucceeded(newest.outcome)) {
      return yield* new ReviewFailed({
        message: newest.error?.message ?? `its session was ${newest.outcome}`,
        reply,
        session,
      });
    }

    if (reply === "") {
      return yield* new ReviewFailed({
        message: "its session ended with no reply",
        reply,
        session,
      });
    }

    return Option.some(ReviewFinished.make({ reply, session }));
  });

  return Effect.fn("Review.review")(function* review(
    input: typeof ReviewInputSchema.Type
  ) {
    const [admitting, admitted] = yield* Effect.timed(admit(input));
    const { cursor } = admitted;

    const finished = yield* observe(admitted, input.after !== undefined).pipe(
      Effect.repeat({ schedule: Schedule.spaced(POLL), until: Option.isSome }),
      // Why: a slow admission must not push the call past the client's tool timeout.
      Effect.timeoutOption(
        Duration.max(Duration.subtract(WAIT, admitting), POLL)
      ),
      Effect.catchIf(isOpenCodeFailure, (failure) =>
        Effect.fail(
          new ReviewUnobserved({ ...cursor, message: failure.message })
        )
      )
    );

    return Option.getOrElse(Option.flatten(finished), () =>
      ReviewRunning.make(cursor)
    );
  });
};
