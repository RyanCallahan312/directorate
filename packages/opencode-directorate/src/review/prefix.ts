import type { SessionContext } from "@opencode/plugin/effect/session";
import { Effect, Option } from "effect";

import { agentNamed, Liaison } from "#agents/agent.ts";
import {
  lockdown,
  restrictUnconfirmedRequest,
  withholdHarness,
} from "#agents/agents.ts";
import {
  bindHostAdapter,
  beforeHookDeadline,
  Host,
  pastHookDeadline,
} from "#platform/platform.ts";
import type { ToolCatalog } from "#platform/platform.ts";
import { SettingsLine } from "#review/settings-line.ts";
import type { Seal } from "#seal/record.ts";
import { HookSessionRouting } from "#seal/seal.ts";
import {
  describeProfile,
  profileGuide,
  selectProfile,
} from "#settings/file.ts";
import { describe, SettingsStore } from "#settings/settings.ts";

const liaisonSettings = (
  host: Host["Service"],
  routing: Pick<HookSessionRouting["Service"], "directory">,
  settings: SettingsStore["Service"],
  line: SettingsLine["Service"]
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
      return yield* Effect.undefined;
    }

    const directory = directoryWithinDeadline.value ?? host.location.directory;

    return yield* settings.load(directory).pipe(
      Effect.map(({ effective }) => {
        if (seal) {
          return describe(effective);
        }

        const profile = selectProfile(effective);

        return [
          profile && `${describeProfile(profile)} (configured default)`,
          profileGuide(effective),
        ]
          .filter(Boolean)
          .join("\n");
      }),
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

      if (seal?.profile) {
        event.system.push({
          text: `[directorate settings] ${describeProfile(seal.profile)}. Sealed run: ${seal.panel ? "panel on" : "panel off"}, budget ${seal.budgetMinutes} min.`,
          type: "text",
        });

        return;
      }

      const servedSettings = seal
        ? yield* line.settingsLine(seal.id)
        : Option.none();

      const settingsText = Option.isNone(servedSettings)
        ? yield* readUnfrozenSettings(event, seal)
        : servedSettings.value;

      if (settingsText !== undefined && settingsText !== "") {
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
  const routing = yield* HookSessionRouting;
  const settings = yield* SettingsStore;
  const line = yield* SettingsLine;
  const { hook } = yield* bindHostAdapter<ToolCatalog>();

  const appendLiaisonSettings = liaisonSettings(host, routing, settings, line);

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
