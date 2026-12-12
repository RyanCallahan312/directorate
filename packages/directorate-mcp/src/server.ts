import { Context, Effect, Layer, Match, Path, Schema } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";

import { OpenCode } from "#opencode.ts";
import type { SessionId } from "#opencode.ts";
import {
  REVIEW_COMMAND,
  reviewer,
  ReviewInputSchema,
  ReviewStatusSchema,
} from "#review.ts";
import type { ReviewFinished, ReviewRunning } from "#review.ts";

export const TOOL_NAME = "directorate_review";

export const PROTOCOLS = [
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
  McpProtocol.v2024_11_05,
] as const;

const INSTRUCTIONS = `The Directorate reviews code in OpenCode and answers with a Directive, its final report. When the user asks for a Directorate review, call ${TOOL_NAME} with the repository's absolute path. A review takes 10 to 60 minutes: when a result says the review is still running, call ${TOOL_NAME} again with the session it names until the review finishes. Relay the Directive verbatim, starting with its verdict and status lines; never call a partial or stale Directive clean.`;

const DESCRIPTION = `Run The Directorate, an evidence-gated code review, on a Git repository. Sends \`/${REVIEW_COMMAND} <request>\` to OpenCode and waits for the Directive, the final report. A review takes 10 to 60 minutes and waits at most 4 minutes per call: a review that is still running names a session to pass back to keep waiting. The review reads the code and never edits it.`;

// Why: the arguments a reply tells the client to send back are encoded by the schema that decodes them.
const encodeInput = Schema.encodeSync(Schema.fromJsonString(ReviewInputSchema));

const continuation = (session: SessionId, request?: string) =>
  encodeInput(request === undefined ? { session } : { request, session });

const finishedText = ({ reply, session }: ReviewFinished) =>
  [
    `The Directorate answered in OpenCode session ${session}. Its reply follows the rule.`,
    [
      "- A Directive: relay it to the user verbatim, starting with its verdict and status lines. Never call a partial or stale Directive clean.",
      `- A question: get the answer, then call ${TOOL_NAME} with ${continuation(session, "<the answer>")}.`,
      `- After fixes: call ${TOOL_NAME} with ${continuation(session, "--recheck")}.`,
    ].join("\n"),
    "---",
    reply,
  ].join("\n\n");

const runningText = ({ session }: ReviewRunning) =>
  `The Directorate is still reviewing in OpenCode session ${session}. Call ${TOOL_NAME} with ${continuation(session)} to keep waiting, and repeat until the review finishes. Until then, do not start another review, and do not edit files in the reviewed directory: an edit after the snapshot makes the Directive stale. The review runs in OpenCode and continues when you stop waiting; stop it there.`;

const MISSING_COMMAND = `OpenCode has no /${REVIEW_COMMAND} command for this directory. Install The Directorate with \`opencode plugin add @rc312/opencode-directorate\`, set experimental.subagent_depth to at least 2 in the OpenCode config, restart OpenCode, and call ${TOOL_NAME} again.`;

const answer = (text: string, isError = false) =>
  new McpSchema.CallToolResult({
    content: [{ text, type: "text" }],
    isError,
  });

const decodeInput = Schema.decodeUnknownEffect(ReviewInputSchema);

const inputSchema = Schema.decodeUnknownSync(McpSchema.ToolJson)(
  Schema.toJsonSchemaDocument(ReviewInputSchema).schema
);

/** Registers `directorate_review`, the one tool this server offers. */
export const makeReviewTool = (sessionTitle: string) =>
  Layer.effectDiscard(
    Effect.gen(function* registerReviewTool() {
      const server = yield* McpServer.McpServer;
      const review = reviewer(yield* OpenCode, yield* Path.Path, sessionTitle);

      const failureText = Match.typeTags<
        Effect.Error<ReturnType<typeof review>>
      >()({
        ApiRejected: (failure) =>
          failure.commandMissing
            ? MISSING_COMMAND
            : `OpenCode refused ${failure.operation}: ${failure.message}`,
        InvalidReviewRequest: (failure) => failure.message,
        OpenCodeUnavailable: (failure) => failure.message,
        ReviewFailed: (failure) =>
          [
            `The review in OpenCode session ${failure.session} did not finish: ${failure.message}. Never present what follows as a complete Directive.`,
            ...(failure.reply === "" ? [] : ["---", failure.reply]),
          ].join("\n\n"),
        ReviewUnobserved: (failure) =>
          `Lost sight of the review in OpenCode session ${failure.session}: ${failure.message} The review may still be running: call ${TOOL_NAME} with ${continuation(failure.session)} to keep waiting.`,
        UnexpectedReply: (failure) =>
          `OpenCode answered ${failure.operation} in a shape this server does not read: ${failure.message}`,
      });

      yield* server.addTool({
        annotations: Context.empty(),
        handle: Effect.fnUntraced(function* handle(payload) {
          const input = yield* decodeInput(payload).pipe(
            Effect.mapError(
              (issue) => new McpSchema.InvalidParams({ message: issue.message })
            )
          );

          return yield* review(input).pipe(
            Effect.match({
              onFailure: (failure) => answer(failureText(failure), true),
              onSuccess: (status) =>
                answer(
                  ReviewStatusSchema.match(status, {
                    ReviewFinished: finishedText,
                    ReviewRunning: runningText,
                  })
                ),
            })
          );
        }),
        tool: new McpSchema.Tool({
          annotations: {
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
            readOnlyHint: false,
            title: "Directorate review",
          },
          description: DESCRIPTION,
          inputSchema,
          name: TOOL_NAME,
        }),
      });
    })
  );

/** The MCP server over stdio. It needs the platform's `Stdio` and `Path`, and an `OpenCode`. */
export const serverLayer = (sessionTitle: string, version: string) =>
  McpServer.layerStdio({
    instructions: INSTRUCTIONS,
    name: "directorate",
    protocols: PROTOCOLS,
    registrations: makeReviewTool(sessionTitle),
    version,
  });
