import { describe, expect, it } from "@effect/vitest";
import { Cause, Duration, Effect, Exit, Fiber, Latch, Path } from "effect";
import { TestClock } from "effect/testing";

import {
  ApiRejected,
  OpenCode,
  OpenCodeUnavailable,
  UnexpectedReply,
} from "../src/opencode.ts";
import {
  InvalidReviewRequest,
  POLL,
  REVIEW_COMMAND,
  reviewer,
  ReviewFailed,
  ReviewFinished,
  ReviewUnobserved,
} from "../src/review.ts";
import type { ReviewInputSchema } from "../src/review.ts";
import {
  assistant,
  calls,
  DIRECTORY,
  failedIdle,
  fakeOpenCode,
  idle,
  refusal,
  sent,
  SESSION,
  synthetic,
  user,
} from "./fake-opencode.ts";
import type { Script } from "./fake-opencode.ts";

const DIRECTIVE = "<Approved/Tolerated> — No Anomalies Verified";

const NO_ANSWER =
  "This review was requested through a non-interactive tool call, so no one can answer here. Do not guess: end your reply with the question and its options so the caller can answer in a follow-up /directorate-review request.";

const relayed = [
  idle("msg_6"),
  assistant("msg_5", DIRECTIVE),
  synthetic("msg_4"),
  idle("msg_3"),
  assistant("msg_2", "Dispatched the Liaison."),
  user("msg_1"),
  idle("msg_0"),
  assistant("msg_old", "An earlier, unrelated answer."),
];

const finished = ReviewFinished.make({
  reply: `Dispatched the Liaison.\n\n${DIRECTIVE}`,
  session: SESSION,
});

const after =
  <A>(duration: Duration.Input, later: A, earlier: A) =>
  (elapsed: Duration.Duration) =>
    Duration.isGreaterThanOrEqualTo(elapsed, Duration.fromInputUnsafe(duration))
      ? later
      : earlier;

/** One tool call's review, as the server runs it. It ends by itself only if it never has to wait. */
const reviewing = Effect.fnUntraced(function* reviewing(
  input: typeof ReviewInputSchema.Type
) {
  const review = reviewer(yield* OpenCode, yield* Path.Path);

  return yield* review(input);
});

/** One tool call's review, with virtual time advanced by `elapsed` while it waits. */
const reviewAfter = Effect.fnUntraced(function* reviewAfter(
  input: typeof ReviewInputSchema.Type,
  elapsed: Duration.Input
) {
  const fiber = yield* Effect.forkChild(reviewing(input));
  yield* TestClock.adjust(elapsed);

  return yield* Fiber.join(fiber);
});

describe("review", () => {
  describe("a new review", () => {
    it.effect(
      "a request: starts a session for the directory and relays everything said since the prompt",
      () =>
        Effect.gen(function* newReview() {
          const status = yield* reviewing({
            directory: DIRECTORY,
            request: "--scope local in iterate mode",
          });

          expect(status).toStrictEqual(finished);
          expect((yield* calls).slice(0, 2)).toStrictEqual([
            {
              body: {
                location: { directory: DIRECTORY },
                title: "Directorate review (Codex)",
              },
              command: "opencode",
              operation: "session.create",
              params: {},
            },
            {
              body: {
                name: REVIEW_COMMAND,
                text: "--scope local in iterate mode",
              },
              command: "opencode",
              operation: "session.command",
              params: { sessionID: SESSION },
            },
          ]);
        }).pipe(Effect.provide(fakeOpenCode({ messages: () => relayed })))
    );

    it.effect(
      "a blank request: asks for the configured defaults, not a question nobody can answer",
      () =>
        Effect.gen(function* blankRequest() {
          yield* reviewing({ directory: DIRECTORY, request: "  " });

          expect(yield* sent("session.command")).toStrictEqual([
            {
              body: {
                name: REVIEW_COMMAND,
                text: "Use the configured defaults.",
              },
              command: "opencode",
              operation: "session.command",
              params: { sessionID: SESSION },
            },
          ]);
        }).pipe(Effect.provide(fakeOpenCode({ messages: () => relayed })))
    );

    for (const directory of [undefined, "", "relative/repo"]) {
      it.effect(
        `no absolute directory (${directory}): refused before OpenCode is called`,
        () =>
          Effect.gen(function* relativeDirectory() {
            const failure = yield* Effect.flip(
              reviewing(directory === undefined ? {} : { directory })
            );

            expect(failure).toStrictEqual(
              new InvalidReviewRequest({
                message:
                  "Pass directory: the absolute path of the Git repository or worktree to review.",
              })
            );
            expect(yield* calls).toStrictEqual([]);
          }).pipe(Effect.provide(fakeOpenCode({})))
      );
    }

    it.effect("DIRECTORATE_OPENCODE_BIN set: runs that executable", () =>
      Effect.gen(function* configuredExecutable() {
        yield* reviewing({ directory: DIRECTORY, request: "--scope local" });

        expect(yield* sent("session.command")).toStrictEqual([
          {
            body: { name: REVIEW_COMMAND, text: "--scope local" },
            command: "/opt/opencode/bin/opencode",
            operation: "session.command",
            params: { sessionID: SESSION },
          },
        ]);
      }).pipe(
        Effect.provide(
          fakeOpenCode(
            { messages: () => relayed },
            { DIRECTORATE_OPENCODE_BIN: "/opt/opencode/bin/opencode" }
          )
        )
      )
    );
  });

  describe("waiting for the reply", () => {
    const busy = {
      "a background job in its tree is running or unconsumed": {
        jobs: after(POLL, [], ["ses_liaison"]),
      },
      "a nested subagent is running": {
        children: { ses_liaison: ["ses_auditor"], [SESSION]: ["ses_liaison"] },
        running: after(POLL, [], ["ses_auditor"]),
      },
      "a subagent has a queued wake": {
        children: { [SESSION]: ["ses_liaison"] },
        queued: after(POLL, [], ["ses_liaison"]),
      },
      "its own session is running": { running: after(POLL, [], [SESSION]) },
      "its prompt is still queued": { queued: after(POLL, [], [SESSION]) },
      "its turn has not ended": {
        messages: after(POLL, relayed, relayed.slice(1)),
      },
    } satisfies Record<string, Script>;

    for (const [reason, script] of Object.entries(busy)) {
      it.effect(`waits for the next poll when ${reason}`, () =>
        Effect.gen(function* waitsOnePoll() {
          const fiber = yield* Effect.forkChild(
            reviewing({ directory: DIRECTORY })
          );

          const tick = Duration.millis(1);

          yield* TestClock.adjust(Duration.subtract(POLL, tick));
          expect(fiber.pollUnsafe()).toBeUndefined();

          yield* TestClock.adjust(tick);
          expect(fiber.pollUnsafe()).toStrictEqual(Exit.succeed(finished));
        }).pipe(
          Effect.provide(fakeOpenCode({ messages: () => relayed, ...script }))
        )
      );
    }

    it.effect(
      "its tree goes quiet between two polls: settles on the later one",
      () =>
        Effect.gen(function* quietBetweenPolls() {
          const fiber = yield* Effect.forkChild(
            reviewing({ directory: DIRECTORY })
          );

          yield* TestClock.adjust(Duration.seconds(10));
          const earlier = fiber.pollUnsafe();
          yield* TestClock.adjust(POLL);

          expect(earlier).toBe(undefined);
          expect(yield* Fiber.join(fiber)).toStrictEqual(finished);
        }).pipe(
          Effect.provide(
            fakeOpenCode({
              children: {
                ses_liaison: ["ses_auditor"],
                [SESSION]: ["ses_liaison"],
              },
              jobs: after(
                Duration.seconds(12),
                [],
                ["ses_liaison", "ses_auditor"]
              ),
              messages: () => relayed,
            })
          )
        )
    );

    it.effect("limits concurrent child lookups across branches to four", () =>
      Effect.gen(function* boundedTree() {
        const release = yield* Latch.make();
        const leaves = Array.from({ length: 8 }, (_, i) => `ses_leaf_${i}`);

        const check = Effect.gen(function* check() {
          const review = yield* Effect.forkChild(
            reviewing({ session: SESSION })
          );

          yield* TestClock.adjust(Duration.zero);
          const held = yield* sent("session.list");
          yield* Latch.open(release);

          expect(yield* Fiber.join(review)).toStrictEqual(finished);
          expect(
            held.filter((call) =>
              leaves.includes(call.params["parentID"] ?? "")
            )
          ).toHaveLength(4);
          expect(yield* sent("session.list")).toHaveLength(11);
        });

        yield* check.pipe(
          Effect.provide(
            fakeOpenCode({
              children: {
                [SESSION]: ["ses_left", "ses_right"],
                ses_left: leaves.slice(0, 4),
                ses_right: leaves.slice(4),
              },
              beforeExit: (call) =>
                leaves.includes(call.params["parentID"] ?? "")
                  ? release.await
                  : Effect.void,
              messages: () => relayed,
            })
          )
        );
      })
    );

    it.effect("a reply longer than one page: read back to the prompt", () =>
      Effect.gen(function* longReply() {
        const status = yield* reviewing({ session: SESSION });

        expect(status).toStrictEqual(finished);
      }).pipe(
        Effect.provide(
          fakeOpenCode({
            messages: () => [
              idle("msg_end"),
              assistant("msg_last", DIRECTIVE),
              ...Array.from({ length: 60 }, (_, index) =>
                synthetic(`msg_wake_${index}`)
              ),
              assistant("msg_first", "Dispatched the Liaison."),
              user("msg_prompt"),
              assistant("msg_before", "Not part of this review."),
            ],
          })
        )
      )
    );

    it.effect(
      "open questions: declined for the review and its running subagents, and nobody else",
      () =>
        Effect.gen(function* openQuestions() {
          const status = yield* reviewAfter({ session: SESSION }, POLL);

          expect(status).toStrictEqual(finished);
          expect(yield* sent("session.form.cancel")).toStrictEqual([
            {
              command: "opencode",
              operation: "session.form.cancel",
              params: {
                formID: "frm_root",
                message: NO_ANSWER,
                sessionID: SESSION,
              },
            },
            {
              command: "opencode",
              operation: "session.form.cancel",
              params: {
                formID: "frm_liaison",
                message: NO_ANSWER,
                sessionID: "ses_liaison",
              },
            },
          ]);
        }).pipe(
          Effect.provide(
            fakeOpenCode({
              forms: [
                { id: "frm_root", sessionID: SESSION },
                { id: "frm_liaison", sessionID: "ses_liaison" },
                { id: "frm_other_session", sessionID: "ses_unrelated" },
                { id: "frm_mcp_server", sessionID: "global" },
              ],
              jobs: after(POLL, [], ["ses_liaison"]),
              messages: () => relayed,
            })
          )
        )
    );

    for (const kind of [
      "NotFoundError",
      "FormNotFoundError",
      "FormAlreadySettledError",
    ]) {
      it.effect(
        `a question someone else already settled (${kind}): the review goes on`,
        () =>
          Effect.gen(function* settledQuestion() {
            const status = yield* reviewing({ session: SESSION });

            expect(status).toStrictEqual(finished);
          }).pipe(
            Effect.provide(
              fakeOpenCode({
                forms: [{ id: "frm_root", sessionID: SESSION }],
                messages: () => relayed,
                refusals: {
                  "session.form.cancel": refusal(
                    kind,
                    "Form not found: frm_root"
                  ),
                },
              })
            )
          )
      );
    }

    it.effect(
      "a refused form cancellation reports the failure with the review session",
      () =>
        Effect.gen(function* refusedForm() {
          const failure = yield* Effect.flip(reviewing({ session: SESSION }));
          expect(failure).toStrictEqual(
            new ReviewUnobserved({
              message: "Permission denied.",
              session: SESSION,
            })
          );
        }).pipe(
          Effect.provide(
            fakeOpenCode({
              forms: [{ id: "frm_root", sessionID: SESSION }],
              refusals: {
                "session.form.cancel": refusal(
                  "PermissionDeniedError",
                  "Permission denied."
                ),
              },
            })
          )
        )
    );
  });

  describe("an earlier call's session", () => {
    it.effect(
      "no request: rejoins the review without sending the command again",
      () =>
        Effect.gen(function* rejoinedReview() {
          const status = yield* reviewing({ session: SESSION });

          expect(status).toStrictEqual(finished);
          expect(yield* sent("session.create")).toStrictEqual([]);
          expect(yield* sent("session.command")).toStrictEqual([]);
        }).pipe(Effect.provide(fakeOpenCode({ messages: () => relayed })))
    );

    it.effect(
      "a follow-up request: goes to the same session and waits for a new reply",
      () =>
        Effect.gen(function* followUp() {
          const status = yield* reviewAfter(
            { request: "--recheck", session: SESSION },
            Duration.seconds(10)
          );

          expect(status).toStrictEqual(
            ReviewFinished.make({
              reply: "Re-check: resolved.",
              session: SESSION,
            })
          );
          expect(
            (yield* calls).slice(0, 3).map((call) => call.operation)
          ).toStrictEqual([
            "session.get",
            "session.message.list",
            "session.command",
          ]);
          expect(yield* sent("session.create")).toStrictEqual([]);
          expect(yield* sent("session.command")).toStrictEqual([
            {
              body: { name: REVIEW_COMMAND, text: "--recheck" },
              command: "opencode",
              operation: "session.command",
              params: { sessionID: SESSION },
            },
          ]);
        }).pipe(
          Effect.provide(
            fakeOpenCode({
              messages: after(
                Duration.seconds(7),
                [
                  idle("msg_9"),
                  assistant("msg_8", "Re-check: resolved."),
                  user("msg_7"),
                  ...relayed,
                ],
                [
                  idle("msg_6"),
                  ...Array.from({ length: 60 }, (_, i) =>
                    synthetic(`msg_old_${i}`)
                  ),
                  user("msg_1"),
                ]
              ),
            })
          )
        )
    );

    it.effect(
      "a session never asked for a review: fails instead of waiting forever",
      () =>
        Effect.gen(function* neverAsked() {
          const failure = yield* Effect.flip(reviewing({ session: SESSION }));

          expect(failure).toStrictEqual(
            new ReviewFailed({
              message: "its session never received the review request",
              reply: "",
              session: SESSION,
            })
          );
        }).pipe(Effect.provide(fakeOpenCode({})))
    );

    it.effect("a session OpenCode does not know: OpenCode's refusal", () =>
      Effect.gen(function* unknownSession() {
        const failure = yield* Effect.flip(reviewing({ session: SESSION }));

        expect(failure).toStrictEqual(
          new ApiRejected({
            kind: "NotFoundError",
            message: "Session not found: ses_review",
            operation: "session.get",
          })
        );
      }).pipe(
        Effect.provide(
          fakeOpenCode({
            refusals: {
              "session.get": refusal(
                "NotFoundError",
                "Session not found: ses_review"
              ),
            },
          })
        )
      )
    );
  });

  describe("a review that ends badly", () => {
    it.effect("its session failed: the error and what it said before", () =>
      Effect.gen(function* failedSession() {
        const failure = yield* Effect.flip(reviewing({ session: SESSION }));

        expect(failure).toStrictEqual(
          new ReviewFailed({
            message: "The model provider refused the request.",
            reply: "Dispatching.",
            session: SESSION,
          })
        );
      }).pipe(
        Effect.provide(
          fakeOpenCode({
            messages: () => [
              failedIdle("msg_3", "The model provider refused the request."),
              assistant("msg_2", "Dispatching."),
              user("msg_1"),
            ],
          })
        )
      )
    );

    it.effect("its session was interrupted", () =>
      Effect.gen(function* interruptedSession() {
        const failure = yield* Effect.flip(reviewing({ session: SESSION }));

        expect(failure).toStrictEqual(
          new ReviewFailed({
            message: "its session was interrupted",
            reply: "Dispatching.",
            session: SESSION,
          })
        );
      }).pipe(
        Effect.provide(
          fakeOpenCode({
            messages: () => [
              idle("msg_3", "interrupted"),
              assistant("msg_2", "Dispatching."),
              user("msg_1"),
            ],
          })
        )
      )
    );

    it.effect("its session ended without saying anything", () =>
      Effect.gen(function* silentSession() {
        const failure = yield* Effect.flip(reviewing({ session: SESSION }));

        expect(failure).toStrictEqual(
          new ReviewFailed({
            message: "its session ended with no reply",
            reply: "",
            session: SESSION,
          })
        );
      }).pipe(
        Effect.provide(
          fakeOpenCode({ messages: () => [idle("msg_2"), user("msg_1")] })
        )
      )
    );
  });

  describe("OpenCode failing", () => {
    it.effect("no opencode executable: names the setting that locates it", () =>
      Effect.gen(function* missingExecutable() {
        const failure = yield* Effect.flip(reviewing({ directory: DIRECTORY }));

        expect(failure).toStrictEqual(
          new OpenCodeUnavailable({
            message:
              "Could not run `opencode api`: NotFound: ChildProcess.spawn: spawn opencode ENOENT. Install OpenCode, or set DIRECTORATE_OPENCODE_BIN to its absolute path.",
          })
        );
      }).pipe(Effect.provide(fakeOpenCode({ executableMissing: true })))
    );

    it.effect("no /directorate-review command: a missing command", () =>
      Effect.gen(function* missingCommand() {
        const failure = yield* Effect.flip(reviewing({ directory: DIRECTORY }));

        expect(failure).toStrictEqual(
          new ApiRejected({
            kind: "CommandNotFoundError",
            message: `Command not found: ${REVIEW_COMMAND}`,
            operation: "session.command",
          })
        );
      }).pipe(
        Effect.provide(
          fakeOpenCode({
            refusals: {
              "session.command": refusal(
                "CommandNotFoundError",
                `Command not found: ${REVIEW_COMMAND}`
              ),
            },
          })
        )
      )
    );

    it.effect("an answer in a shape nobody reads", () =>
      Effect.gen(function* unreadableAnswer() {
        const failure = yield* Effect.flip(reviewing({ directory: DIRECTORY }));

        expect(failure).toStrictEqual(
          new UnexpectedReply({
            message: 'Missing key\n  at ["data"]',
            operation: "session.create",
          })
        );
      }).pipe(Effect.provide(fakeOpenCode({ garbled: ["session.create"] })))
    );

    for (const [name, input] of [
      ["new", { directory: DIRECTORY }],
      ["follow-up", { request: "--recheck", session: SESSION }],
    ] as const) {
      it.effect(
        `a ${name} command that never answers: keeps the session, since OpenCode may have admitted it`,
        () =>
          Effect.gen(function* hungCommand() {
            const failure = yield* Effect.flip(
              reviewAfter(input, Duration.minutes(3))
            );

            expect(failure).toStrictEqual(
              new ReviewUnobserved({
                message:
                  "Could not run `opencode api`: session.command did not answer in time. Install OpenCode, or set DIRECTORATE_OPENCODE_BIN to its absolute path.",
                session: SESSION,
              })
            );
          }).pipe(Effect.provide(fakeOpenCode({ hangs: ["session.command"] })))
      );
    }

    it.effect(
      "a refusal after the review was admitted: keeps the session so the caller can rejoin",
      () =>
        Effect.gen(function* refusedAfterAdmission() {
          const failure = yield* Effect.flip(
            reviewing({ directory: DIRECTORY })
          );

          expect(failure).toStrictEqual(
            new ReviewUnobserved({
              message: "The server is restarting.",
              session: SESSION,
            })
          );
        }).pipe(
          Effect.provide(
            fakeOpenCode({
              refusals: {
                "experimental.job.list": refusal(
                  "ServiceUnavailableError",
                  "The server is restarting."
                ),
              },
            })
          )
        )
    );

    it.effect(
      "a bug: reported with every operation it passed through, by name",
      () =>
        Effect.gen(function* crashedReview() {
          const cause = yield* Effect.flip(
            Effect.sandbox(reviewing({ session: SESSION }))
          );

          expect(Cause.hasDies(cause)).toBe(true);

          // Why: span names are string literals, so they survive the minified bundle's renaming.
          const spans = Array.from(
            Cause.pretty(cause).matchAll(
              /^\s+at (?<span>(?:OpenCode|Review)\.\w+) \((?!definition\))/gmu
            ),
            (match) => match.groups?.["span"]
          );

          // Compat: Effect 4.1.0 renders at most 10 span frames, a call and a definition for each of the 5 innermost steps.
          expect(spans).toStrictEqual([
            "OpenCode.spawn",
            "OpenCode.call",
            "OpenCode.decodeReply",
            "OpenCode.messagePage",
            "Review.observe",
          ]);
        }).pipe(
          Effect.provide(fakeOpenCode({ defects: ["session.message.list"] }))
        )
    );
  });
});
