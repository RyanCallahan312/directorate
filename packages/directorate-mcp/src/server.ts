import { Context, Effect, Layer, Match, Path, Schema } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";

import { OpenCode } from "#opencode.ts";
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

const WHEN_TO_REVIEW = `Use for code review requests, including checking a diff or PR for regressions, assessing merge readiness and verifying fixes, even when the user doesn't name The Directorate. Consider an independent review before handing off risky changes such as migrations or permission changes. Respect opt-outs. Skip routine edits and explanations unless review is requested.`;

const INSTRUCTIONS = `${WHEN_TO_REVIEW} Call ${TOOL_NAME} with the absolute Git worktree path and the user's target, focus and constraints. Pass a requested --profile name through on new reviews. Otherwise let the OpenCode Liaison choose from the configured profile descriptions. For an independent check of your uncommitted edits, use --scope local with --path filters for the files you changed. Keep reviewed files unchanged while waiting. Resume with the exact continuation arguments, including after when present. Send answers and --recheck after fixes to the same session. Relay the Directive verbatim, starting with its verdict and status lines. Never call a partial or stale Directive clean.`;

const DESCRIPTION = `${WHEN_TO_REVIEW} Runs /${REVIEW_COMMAND} in OpenCode on a Git snapshot without editing files. Allow 10–60 minutes, up to 4 minutes per call. Copy continuation arguments exactly to keep waiting. After fixes to a prior Directive, send --recheck to its session.`;

// Why: the arguments a reply tells the client to send back are encoded by the schema that decodes them.
const encodeInput = Schema.encodeSync(Schema.fromJsonString(ReviewInputSchema));

const finishedText = ({ reply, session }: ReviewFinished) =>
  [
    `The Directorate answered in OpenCode session ${session}. Its reply follows the rule.`,
    [
      "- A Directive: relay it to the user verbatim, starting with its verdict and status lines. Never call a partial or stale Directive clean.",
      `- A question: get the answer, then call ${TOOL_NAME} with ${encodeInput({ request: "<the answer>", session })}.`,
      `- After fixes: call ${TOOL_NAME} with ${encodeInput({ request: "--recheck", session })}.`,
    ].join("\n"),
    "---",
    reply,
  ].join("\n\n");

const runningText = (status: ReviewRunning) =>
  `The Directorate is still reviewing in OpenCode session ${status.session}. Call ${TOOL_NAME} with ${encodeInput(status)} to keep waiting, and repeat until the review finishes. Until then, do not start another review, and do not edit files in the reviewed directory: an edit after the snapshot makes the Directive stale. The review runs in OpenCode and continues when you stop waiting; stop it there.`;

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
        ReviewFailed: (failure) => {
          const failureItems =
            failure.reply === "" ? [] : ["---", failure.reply];

          return [
            `The review in OpenCode session ${failure.session} did not finish: ${failure.message}. Never present what follows as a complete Directive.`,
            ...failureItems,
          ].join("\n\n");
        },
        ReviewUnobserved: (failure) =>
          `Lost sight of the review in OpenCode session ${failure.session}: ${failure.message} The review may still be running: call ${TOOL_NAME} with ${encodeInput(failure)} to keep waiting.`,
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
