import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import {
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Result,
  Schema,
} from "effect";
import { McpTest } from "effect/ai";
import { TestClock } from "effect/testing";

import { REVIEW_COMMAND, ReviewInputSchema, WAIT } from "../src/review.ts";
import { makeReviewTool, PROTOCOLS, TOOL_NAME } from "../src/server.ts";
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
  user,
} from "./fake-opencode.ts";

const reviewTool = makeReviewTool("Test review");

const DIRECTIVE = "<Hold/Blocking — Do Not Merge>\n\nStatus: complete";

const relayed = [idle("msg_3"), assistant("msg_2", DIRECTIVE), user("msg_1")];

/** A tool result as a client reads it: one block of plain text, marked as an error or not, and nothing else. */
const ToolResultSchema = Schema.Struct({
  content: Schema.Tuple([
    Schema.Struct({ text: Schema.String, type: Schema.Literal("text") }),
  ]),
  isError: Schema.Boolean,
  structuredContent: Schema.optionalKey(Schema.Unknown),
});

const decodeToolResult = Schema.decodeUnknownEffect(ToolResultSchema);

const answer = (text: string): typeof ToolResultSchema.Type => ({
  content: [{ text, type: "text" }],
  isError: false,
});

const refused = (text: string): typeof ToolResultSchema.Type => ({
  content: [{ text, type: "text" }],
  isError: true,
});

const decodeContinuation = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ReviewInputSchema)
);

/** The arguments a result tells the client to call the tool with next, decoded as the tool decodes them. */
const continuations = (result: typeof ToolResultSchema.Type) =>
  Effect.forEach(
    result.content[0].text.matchAll(/with (?<json>\{[^}]*\})/gu),
    (match) => decodeContinuation(match.groups?.["json"]),
    { concurrency: 1 }
  );

/** Calls the registered tool through the MCP protocol. */
const called = Effect.fnUntraced(function* called(
  input: Readonly<Record<string, string>>
) {
  const client = yield* McpTest.makeClient(reviewTool, {
    protocols: PROTOCOLS,
  });

  return yield* client.callTool({ arguments: input, name: TOOL_NAME });
});

const answered = (input: Readonly<Record<string, string>>) =>
  Effect.flatMap(called(input), decodeToolResult);

const recheckAfter = Effect.fnUntraced(function* recheckAfter(
  elapsed: Duration.Duration
) {
  const client = yield* McpTest.makeClient(reviewTool, {
    protocols: PROTOCOLS,
  });

  const pending = yield* Effect.forkChild(
    client.callTool({
      arguments: { request: "--recheck", session: SESSION },
      name: TOOL_NAME,
    })
  );

  yield* TestClock.adjust(elapsed);

  return yield* decodeToolResult(yield* Fiber.join(pending));
});

describe("directorate_review", () => {
  describe("tools/list", () => {
    for (const protocol of PROTOCOLS) {
      it.effect(
        `MCP ${protocol.protocolVersion}: one tool for requests and guarded continuations`,
        () =>
          Effect.gen(function* listedTool() {
            const client = yield* McpTest.makeClient(reviewTool, {
              protocols: PROTOCOLS,
              protocolVersion: protocol.protocolVersion,
            });

            const { tools } = yield* client.listTools();

            expect(
              tools.map((tool) => ({
                name: tool.name,
                properties: Object.keys(tool.inputSchema.properties ?? {}),
                required: tool.inputSchema.required,
              }))
            ).toStrictEqual([
              {
                name: TOOL_NAME,
                properties: ["directory", "request", "session", "after"],
                required: undefined,
              },
            ]);
            const description = tools[0]?.description ?? "";
            expect(description).toMatch(/\/directorate-review/u);
            expect(description).toMatch(/code review requests/iu);
            expect(description).toMatch(/regressions/iu);
            expect(description).toContain("--recheck");
          }).pipe(Effect.provide(fakeOpenCode({})))
      );
    }

    it.effect(
      "not marked read-only, so a client that asks before writes asks before starting a review",
      () =>
        Effect.gen(function* writingTool() {
          const client = yield* McpTest.makeClient(reviewTool, {
            protocols: PROTOCOLS,
          });

          const { tools } = yield* client.listTools();

          expect(tools.map((tool) => tool.annotations)).toStrictEqual([
            {
              destructiveHint: false,
              idempotentHint: false,
              openWorldHint: true,
              readOnlyHint: false,
              title: "Directorate review",
            },
          ]);
        }).pipe(Effect.provide(fakeOpenCode({})))
    );
  });

  describe("tools/call", () => {
    it.effect(
      "a finished review: OpenCode's reply as plain text, after the calls that continue it",
      () =>
        Effect.gen(function* finishedReview() {
          const result = yield* answered({
            directory: DIRECTORY,
            request: "PR #123, one model",
          });

          expect(result).toStrictEqual(
            answer(
              [
                "The Directorate answered in OpenCode session ses_review. Its reply follows the rule.",
                [
                  "- A Directive: relay it to the user verbatim, starting with its verdict and status lines. Never call a partial or stale Directive clean.",
                  '- A question: get the answer, then call directorate_review with {"request":"<the answer>","session":"ses_review"}.',
                  '- After fixes: call directorate_review with {"request":"--recheck","session":"ses_review"}.',
                ].join("\n"),
                "---",
                DIRECTIVE,
              ].join("\n\n")
            )
          );
          expect(yield* continuations(result)).toStrictEqual([
            { request: "<the answer>", session: SESSION },
            { request: "--recheck", session: SESSION },
          ]);
        }).pipe(Effect.provide(fakeOpenCode({ messages: () => relayed })))
    );

    it.effect(
      "a review that outlasts the call: names the session to pass back",
      () =>
        Effect.gen(function* runningReview() {
          const client = yield* McpTest.makeClient(reviewTool, {
            protocols: PROTOCOLS,
          });

          const fiber = yield* Effect.forkChild(
            client.callTool({
              arguments: { directory: DIRECTORY },
              name: TOOL_NAME,
            })
          );

          const tick = Duration.millis(1);

          yield* TestClock.adjust(Duration.subtract(WAIT, tick));
          expect(fiber.pollUnsafe()).toBeUndefined();

          yield* TestClock.adjust(tick);
          const result = yield* decodeToolResult(yield* Fiber.join(fiber));

          expect(result).toStrictEqual(
            answer(
              'The Directorate is still reviewing in OpenCode session ses_review. Call directorate_review with {"session":"ses_review"} to keep waiting, and repeat until the review finishes. Until then, do not start another review, and do not edit files in the reviewed directory: an edit after the snapshot makes the Directive stale. The review runs in OpenCode and continues when you stop waiting; stop it there.'
            )
          );
          expect(yield* continuations(result)).toStrictEqual([
            { session: SESSION },
          ]);
        }).pipe(Effect.provide(fakeOpenCode({ jobs: () => ["ses_liaison"] })))
    );

    it.effect(
      "a review that failed: says so, and keeps what it said apart from a Directive",
      () =>
        Effect.gen(function* failedReview() {
          const result = yield* answered({ directory: DIRECTORY });

          expect(result).toStrictEqual(
            refused(
              "The review in OpenCode session ses_review did not finish: The model provider refused the request. Never present what follows as a complete Directive.\n\n---\n\nDispatched the Liaison."
            )
          );
        }).pipe(
          Effect.provide(
            fakeOpenCode({
              messages: () => [
                failedIdle("msg_3", "The model provider refused the request"),
                assistant("msg_2", "Dispatched the Liaison."),
                user("msg_1"),
              ],
            })
          )
        )
    );

    it.effect(
      "a review that failed without saying anything: no rule, and nothing after it",
      () =>
        Effect.gen(function* silentFailure() {
          const result = yield* answered({ directory: DIRECTORY });

          expect(result).toStrictEqual(
            refused(
              "The review in OpenCode session ses_review did not finish: its session ended with no reply. Never present what follows as a complete Directive."
            )
          );
        }).pipe(
          Effect.provide(
            fakeOpenCode({ messages: () => [idle("msg_2"), user("msg_1")] })
          )
        )
    );

    it.effect(
      "a failure after admission: still names the session, so the next call rejoins instead of starting over",
      () =>
        Effect.gen(function* lostReview() {
          const result = yield* answered({ directory: DIRECTORY });

          expect(result).toStrictEqual(
            refused(
              'Lost sight of the review in OpenCode session ses_review: The server is restarting. The review may still be running: call directorate_review with {"session":"ses_review"} to keep waiting.'
            )
          );
          expect(yield* continuations(result)).toStrictEqual([
            { session: SESSION },
          ]);
        }).pipe(
          Effect.provide(
            fakeOpenCode({
              refusals: {
                "session.active": refusal(
                  "UnknownError",
                  "The server is restarting."
                ),
              },
            })
          )
        )
    );

    it.effect(
      "a timed-out recheck never returns the previous Directive on resume",
      () =>
        Effect.gen(function* timedOutRecheck() {
          const lost = yield* recheckAfter(Duration.minutes(3));
          const [resume = {}] = yield* continuations(lost);

          expect(lost.isError).toBe(true);
          expect(resume).toStrictEqual({ after: "msg_3", session: SESSION });

          const result = yield* answered(resume);

          expect(result.isError).toBe(true);
          expect(result.content[0].text).toContain("no new follow-up exchange");
          expect(result.content[0].text).not.toContain(DIRECTIVE);
          expect(yield* continuations(result)).toStrictEqual([]);
          expect(yield* sent("session.command")).toHaveLength(1);
        }).pipe(
          Effect.provide(
            fakeOpenCode({
              hangs: ["session.command"],
              messages: () => relayed,
            })
          )
        )
    );

    it.effect(
      "a follow-up outlasting one call resumes at the new exchange without resending",
      () =>
        Effect.gen(function* delayedRecheck() {
          const running = yield* recheckAfter(WAIT);
          const [resume = {}] = yield* continuations(running);

          expect(running.isError).toBe(false);
          expect(resume).toStrictEqual({ after: "msg_3", session: SESSION });

          yield* TestClock.adjust(Duration.seconds(1));
          const result = yield* answered(resume);

          expect(result.isError).toBe(false);
          expect(result.content[0].text).toContain("Recheck resolved");
          expect(result.content[0].text).not.toContain(DIRECTIVE);
          expect(yield* sent("session.command")).toHaveLength(1);
        }).pipe(
          Effect.provide(
            fakeOpenCode({
              messages: (elapsed) =>
                Duration.isGreaterThan(elapsed, WAIT)
                  ? [
                      idle("msg_6"),
                      assistant("msg_5", "Recheck resolved"),
                      user("msg_4"),
                      ...relayed,
                    ]
                  : relayed,
            })
          )
        )
    );

    it.effect("a cursor cannot start or resend a command", () =>
      Effect.gen(function* invalidContinuation() {
        const result = yield* answered({
          after: "msg_3",
          session: SESSION,
          request: "--recheck",
        });

        expect(result.isError).toBe(true);
        expect(yield* calls).toStrictEqual([]);
      }).pipe(Effect.provide(fakeOpenCode({})))
    );

    it.effect("an OpenCode without The Directorate: how to install it", () =>
      Effect.gen(function* missingPlugin() {
        const result = yield* answered({ directory: DIRECTORY });

        expect(result).toStrictEqual(
          refused(
            "OpenCode has no /directorate-review command for this directory. Install The Directorate with `opencode plugin add @rc312/opencode-directorate`, set experimental.subagent_depth to at least 2 in the OpenCode config, restart OpenCode, and call directorate_review again."
          )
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

    it.effect("any other refusal: the operation and OpenCode's reason", () =>
      Effect.gen(function* refusedCall() {
        const result = yield* answered({ directory: DIRECTORY });

        expect(result).toStrictEqual(
          refused("OpenCode refused session.create: The server is restarting.")
        );
      }).pipe(
        Effect.provide(
          fakeOpenCode({
            refusals: {
              "session.create": refusal(
                "UnknownError",
                "The server is restarting."
              ),
            },
          })
        )
      )
    );

    it.effect("no opencode executable: the setting that locates it", () =>
      Effect.gen(function* missingExecutable() {
        const result = yield* answered({ directory: DIRECTORY });

        expect(result).toStrictEqual(
          refused(
            "Could not run `opencode api`: NotFound: ChildProcess.spawn: spawn opencode ENOENT. Install OpenCode, or set DIRECTORATE_OPENCODE_BIN to its absolute path."
          )
        );
      }).pipe(Effect.provide(fakeOpenCode({ executableMissing: true })))
    );

    it.effect(
      "an answer from OpenCode in a shape nobody reads: the operation and what was wrong",
      () =>
        Effect.gen(function* unreadableAnswer() {
          const result = yield* answered({ directory: DIRECTORY });

          expect(result).toStrictEqual(
            refused(
              'OpenCode answered session.create in a shape this server does not read: Missing key\n  at ["data"]'
            )
          );
        }).pipe(Effect.provide(fakeOpenCode({ garbled: ["session.create"] })))
    );

    it.effect("neither a directory nor a session: asks for the directory", () =>
      Effect.gen(function* missingDirectory() {
        const result = yield* answered({});

        expect(result).toStrictEqual(
          refused(
            "Pass directory: the absolute path of the Git repository or worktree to review."
          )
        );
      }).pipe(Effect.provide(fakeOpenCode({})))
    );

    it.effect(
      "an argument that is not a session id: refused before OpenCode is called",
      () =>
        Effect.gen(function* invalidSession() {
          const result = yield* Effect.result(
            called({ session: "not-a-session" })
          );

          // Compat: MCP 2025-11-25 reports invalid arguments as a tool error; earlier versions as a protocol error.
          expect(
            Result.isFailure(result) || result.success.isError === true
          ).toBe(true);
          expect(yield* calls).toStrictEqual([]);
        }).pipe(Effect.provide(fakeOpenCode({})))
    );
  });
});

const SurfaceSchema = Schema.fromJsonString(
  Schema.Struct({
    commands: Schema.Array(Schema.Struct({ name: Schema.String })),
  })
);

describe("the OpenCode plugin", () => {
  it.effect("registers the command this server sends", () =>
    Effect.gen(function* registeredCommand() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const surface = yield* fs.readFileString(
        path.join(
          import.meta.dirname,
          "../../opencode-directorate/test/stored/surface.json"
        )
      );

      const { commands } = yield* Schema.decodeEffect(SurfaceSchema)(surface);

      expect(
        commands.filter((command) => command.name === REVIEW_COMMAND)
      ).toStrictEqual([{ name: REVIEW_COMMAND }]);
    }).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)))
  );
});
