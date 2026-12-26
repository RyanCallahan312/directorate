import type { Plugin } from "@opencode/plugin/effect";
import type { CommandDefinition } from "@opencode/plugin/effect/command";
import { Struct, Effect } from "effect";

import { Liaison } from "#agents/agent.ts";
import { submitHostPrompt } from "#platform/platform.ts";
import {
  hasSelectionFlag,
  InvalidRequest,
  recheckFlag,
  reviewRequest,
} from "#review/request.ts";
import { profilesOf, selectProfile } from "#settings/file.ts";
import type { SettingsStore } from "#settings/settings.ts";

export const reviewCommand = (
  host: Plugin.Context,
  settings: SettingsStore["Service"]
) =>
  ({
    description:
      "Start a Directorate review [request, --profile name, --scope branch|local|repository|staged|unstaged|committed|name, --path, --exclude, --include-untracked, --since-last-review, or --recheck <seal>]",
    execute: ({ delivery, prompt, sessionID }) => {
      const recheck = recheckFlag(prompt.text);

      if (recheck) {
        const { rest, seal } = recheck;

        if (rest.startsWith("=") || hasSelectionFlag(rest)) {
          return Effect.fail(
            new InvalidRequest({
              message:
                "Use --recheck alone for the latest Directive, or --recheck <seal id> (directorate-…).",
            })
          );
        }

        const directive =
          seal !== undefined && seal !== ""
            ? `\`${seal}\``
            : "the latest Directive";

        return submitHostPrompt(
          host,
          Struct.assign(prompt, {
            delivery,
            sessionID,
            text: [
              rest ? `<user_request>\n${rest}\n</user_request>` : "",
              `Re-check ${directive} after fixes${rest ? `, with the <user_request> above as its focus` : ""}. If you dispatched the ${Liaison.id} that issued it in this conversation, send that session a follow-up asking for the re-check. Otherwise dispatch ${Liaison.id} to re-check it: ${seal !== undefined && seal !== "" ? `tell it to pass recheck: "${seal}" to directorate_seal` : "it finds the latest reported seal with directorate_ledger_list and passes it as recheck to directorate_seal"}. Wait for the Liaison and relay its final Directive verbatim. Do not run the review yourself.`,
            ]
              .filter(Boolean)
              .join("\n\n"),
          })
        );
      }

      return Effect.gen(function* submitReviewPrompt() {
        const choices = (name?: string) =>
          settings.load(host.location.directory).pipe(
            Effect.map(({ effective }) => ({
              profiles: Object.keys(profilesOf(effective)),
              scopes: Object.keys(selectProfile(effective, name)?.scopes ?? {}),
            })),
            Effect.mapError(
              (cause) => new InvalidRequest({ message: cause.message })
            )
          );

        const text = yield* reviewRequest(prompt.text, choices);
        yield* submitHostPrompt(
          host,
          Struct.assign(prompt, { delivery, sessionID, text })
        );
      });
    },
    name: "directorate-review",
  }) satisfies CommandDefinition;
