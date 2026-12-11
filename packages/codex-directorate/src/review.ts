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
        "What to review, in plain language, as typed after /directorate-review: the target, a focus, the mode (iterate, standard, or deep-audit), one model or a panel. May start with --scope branch, --scope local, or --scope repository, or with --recheck (optionally a seal id) to re-check a Directive after fixes. Omit to review with the configured defaults.",
    })
  ),
  session: Schema.optionalKey(
    SessionIdSchema.annotate({
      description:
        "OpenCode session named by an earlier call. Alone, it keeps waiting for that review. With request, it sends the request to that session: an answer to its question, or --recheck.",
    })
  ),
});

export class ReviewFinished extends Schema.TaggedClass<
  ReviewFinished,
  { readonly brand: unique symbol }
>()("ReviewFinished", { reply: Schema.String, session: SessionIdSchema }) {}

export class ReviewRunning extends Schema.TaggedClass<
  ReviewRunning,
  { readonly brand: unique symbol }
>()("ReviewRunning", { session: SessionIdSchema }) {}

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

/** OpenCode stopped answering after the review was admitted; the review itself may still be running. */
export class ReviewUnobserved extends Schema.TaggedError<
  ReviewUnobserved,
  { readonly brand: unique symbol }
>()("ReviewUnobserved", { message: Schema.String, session: SessionIdSchema }) {}

/** How long one call lasts, admission included. Codex ends a tool call after 300 seconds unless its configuration says otherwise. */
export const WAIT = Duration.minutes(4);

export const POLL = Duration.seconds(5);

const SESSION_TITLE = "Directorate review (Codex)";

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
export const reviewer = (opencode: OpenCode["Service"], path: Path.Path) => {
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

  const newestMessage = Effect.fn("Review.newestMessage")(
    function* newestMessage(session: SessionId) {
      const newest = yield* Stream.runHead(opencode.latestExchange(session));

      return newest.pipe(Option.map((message) => message.id));
    }
  );

  // Why: a command may have been admitted even if the CLI did not answer. Rejoin its session rather than resending it.
  const sendRequest = (session: SessionId, request: string) =>
    opencode
      .runCommand(session, REVIEW_COMMAND, request)
      .pipe(
        Effect.catchTag("OpenCodeUnavailable", (failure) =>
          Effect.fail(
            new ReviewUnobserved({ message: failure.message, session })
          )
        )
      );

  const admit = Effect.fn("Review.admit")(function* admit(
    input: typeof ReviewInputSchema.Type
  ) {
    const { directory, request, session } = input;

    if (session !== undefined) {
      const { location } = yield* opencode.session(session);

      if (request === undefined || isBlank(request)) {
        return {
          directory: location.directory,
          session,
          stale: Option.none<string>(),
        };
      }

      const stale = yield* newestMessage(session);
      yield* sendRequest(session, request);

      return { directory: location.directory, session, stale };
    }

    if (directory === undefined || !path.isAbsolute(directory)) {
      return yield* new InvalidReviewRequest({
        message:
          "Pass directory: the absolute path of the Git repository or worktree to review.",
      });
    }

    const created = yield* opencode.createSession(directory, SESSION_TITLE);

    yield* sendRequest(
      created.id,
      request === undefined || isBlank(request) ? DEFAULT_REQUEST : request
    );

    return {
      directory: created.location.directory,
      session: created.id,
      stale: Option.none<string>(),
    };
  });

  const observe = Effect.fn("Review.observe")(function* observe({
    directory,
    session,
    stale,
  }: Effect.Success<ReturnType<typeof admit>>) {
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

    if (!isIdleMessage(newest) || Option.contains(stale, newest.id)) {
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
    const { session } = admitted;

    const finished = yield* observe(admitted).pipe(
      Effect.repeat({ schedule: Schedule.spaced(POLL), until: Option.isSome }),
      // Why: a slow admission must not push the call past the client's tool timeout.
      Effect.timeoutOption(
        Duration.max(Duration.subtract(WAIT, admitting), POLL)
      ),
      Effect.catchIf(isOpenCodeFailure, (failure) =>
        Effect.fail(new ReviewUnobserved({ message: failure.message, session }))
      )
    );

    return Option.getOrElse(Option.flatten(finished), () =>
      ReviewRunning.make({ session })
    );
  });
};
