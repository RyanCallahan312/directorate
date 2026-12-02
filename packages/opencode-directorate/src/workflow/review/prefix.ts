import type { SessionContext } from "@opencode/plugin/effect/session";
import { Effect, Option } from "effect";

import { agentNamed, Liaison } from "../../feature/agents/agent.ts";
import {
  lockdown,
  restrictUnconfirmedRequest,
  withholdHarness,
} from "../../feature/agents/agents.ts";
import { describe, SettingsStore } from "../../feature/settings/settings.ts";
import {
  bindHostAdapter,
  beforeHookDeadline,
  Host,
  pastHookDeadline,
} from "../../platform/platform.ts";
import type { ToolCatalog } from "../../platform/platform.ts";
import type { Seal } from "../../seal/record.ts";
import { SessionRouting } from "../../seal/seal.ts";
import { ReviewBureau } from "./bureau.ts";

const liaisonSettings = (
  host: Host["Service"],
  routing: SessionRouting["Service"],
  settings: SettingsStore["Service"],
  bureau: ReviewBureau["Service"]
) => {
  const readUnfrozenSettings = Effect.fnUntraced(function* readUnfrozenSettings(
    event: SessionContext,
    seal: Seal | undefined
  ) {
    const directoryWithinDeadline =
      seal?.repo === undefined
        ? yield* routing
            .directory(event.sessionID)
            .pipe(
              beforeHookDeadline(`the record of ${event.sessionID}`),
              Effect.asSome,
              pastHookDeadline(
                Option.none<string | undefined>(),
                "the request goes without a settings line"
              )
            )
        : Option.some(seal.repo);

    if (Option.isNone(directoryWithinDeadline)) {
      return;
    }

    const directory = directoryWithinDeadline.value ?? host.location.directory;

    return yield* settings.load(directory).pipe(
      Effect.map((loaded) => describe(loaded.effective)),
      Effect.catch((error) => Effect.succeed(`unreadable: ${error.message}`)),
      beforeHookDeadline(`the settings of ${directory}`),
      pastHookDeadline(undefined, "the request goes without a settings line")
    );
  });

  const appendLiaisonSettings = Effect.fnUntraced(
    function* appendLiaisonSettings(
      event: SessionContext,
      seal: Seal | undefined
    ) {
      if (agentNamed(event.agent) !== Liaison) {
        return;
      }

      const servedSettings = seal
        ? yield* bureau.settingsLine(seal.id)
        : Option.none();

      const settingsText = Option.isNone(servedSettings)
        ? yield* readUnfrozenSettings(event, seal)
        : servedSettings.value;

      if (settingsText) {
        event.system.push({
          text: `[directorate settings] ${settingsText}`,
          type: "text",
        });
      }
    }
  );

  return appendLiaisonSettings;
};

export const sessionPrefix = Effect.fnUntraced(function* sessionPrefix() {
  const host = yield* Host;
  const routing = yield* SessionRouting;
  const settings = yield* SettingsStore;
  const bureau = yield* ReviewBureau;
  const { hook } = yield* bindHostAdapter<ToolCatalog>();

  const appendLiaisonSettings = liaisonSettings(
    host,
    routing,
    settings,
    bureau
  );

  for (const kind of ["context", "compaction", "generate"] as const) {
    yield* host.session.hook(
      kind,
      hook(kind, function* applySessionPrefix(event) {
        if (yield* withholdHarness(event)) {
          return;
        }

        const lookupTimedOut = Option.none<Seal | undefined>();

        const confirmedReview = yield* routing
          .hinted(event.sessionID)
          .pipe(
            Effect.asSome,
            pastHookDeadline(
              lookupTimedOut,
              "the request offers only the tools kept at lockdown"
            )
          );

        if (Option.isNone(confirmedReview)) {
          yield* restrictUnconfirmedRequest(event);

          return;
        }

        const confirmedSeal = confirmedReview.value;

        yield* appendLiaisonSettings(event, confirmedSeal);

        if (!confirmedSeal) {
          return;
        }

        yield* lockdown(event, confirmedSeal);
      })
    );
  }
});
