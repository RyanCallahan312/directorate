import type { Plugin } from "@opencode/plugin/effect";
import type { CommandDefinition } from "@opencode/plugin/effect/command";
import { Effect } from "effect";

import { Liaison } from "../../feature/agents/agent.ts";
import { InvalidRequest, recheckFlag, reviewRequest } from "./request.ts";

export const reviewCommand = (host: Plugin.Context) =>
  ({
    description:
      "Start a Directorate review [request, --scope branch|local|repository, or --recheck <seal>]",
    execute: ({ delivery, prompt, sessionID }) => {
      const recheck = recheckFlag(prompt.text);

      if (recheck) {
        const { rest, seal } = recheck;

        if (rest.startsWith("=")) {
          return Effect.fail(
            new InvalidRequest({
              message:
                "Use --recheck alone for the latest Directive, or --recheck <seal id> (directorate-…).",
            })
          );
        }

        const directive = seal ? `\`${seal}\`` : "the latest Directive";

        return host.session
          .prompt({
            ...prompt,
            delivery,
            sessionID,
            text: [
              rest ? `<user_request>\n${rest}\n</user_request>` : "",
              `Re-check ${directive} after fixes${rest ? `, with the <user_request> above as its focus` : ""}. If you dispatched the ${Liaison.id} that issued it in this conversation, send that session a follow-up asking for the re-check. Otherwise dispatch ${Liaison.id} to re-check it: ${seal ? `tell it to pass recheck: "${seal}" to directorate_seal` : "it finds the latest reported seal with directorate_ledger_list and passes it as recheck to directorate_seal"}. Wait for the Liaison and relay its final Directive verbatim. Do not run the review yourself.`,
            ]
              .filter(Boolean)
              .join("\n\n"),
          })
          .pipe(Effect.asVoid);
      }

      return Effect.gen(function* submitReviewPrompt() {
        const text = yield* reviewRequest(prompt.text, "ask");
        yield* host.session.prompt({ ...prompt, delivery, sessionID, text });
      });
    },
    name: "directorate-review",
  }) satisfies CommandDefinition;
