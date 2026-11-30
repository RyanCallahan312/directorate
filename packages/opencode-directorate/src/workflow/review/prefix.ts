// The session prefix, as one hook per request kind: the Liaison's `[directorate settings]` line, then the lockdown notice
// and tool stripping. One hook, so both read one active seal and the prefix is built in one pass, in this order.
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

/** The session prefix hooks: the Liaison's `[directorate settings]` line for its active seal, then the lockdown. */
export const sessionPrefix = Effect.fnUntraced(function* sessionPrefix() {
  const host = yield* Host;
  const routing = yield* SessionRouting;
  const settings = yield* SettingsStore;
  const bureau = yield* ReviewBureau;
  const { hook } = yield* bindHostAdapter<ToolCatalog>();

  /**
   * The configured defaults for the session's directory, read now; a read that fails says so, for this request only.
   * None when the host did not name the session's directory within the hook's deadline.
   */
  const unfrozen = Effect.fnUntraced(function* unfrozen(
    event: SessionContext,
    seal: Seal | undefined
  ) {
    const named =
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

    if (Option.isNone(named)) {
      return;
    }

    const directory = named.value ?? host.location.directory;

    // Read from the local disk within the hook's deadline; past it, the request goes without a settings line.
    return yield* settings.load(directory).pipe(
      Effect.map((loaded) => describe(loaded.effective)),
      Effect.catch((error) => Effect.succeed(`unreadable: ${error.message}`)),
      beforeHookDeadline(`the settings of ${directory}`),
      pastHookDeadline(undefined, "the request goes without a settings line")
    );
  });

  /**
   * The Liaison's settings line: frozen by its open review's actor (Review.open.settings), so mid-review edits to
   * directorate.json never bust the KV-cache prefix; read unfrozen without one, or when the review does not serve it.
   */
  const settingsLine = Effect.fnUntraced(function* settingsLine(
    event: SessionContext,
    seal: Seal | undefined
  ) {
    if (agentNamed(event.agent) !== Liaison) {
      return;
    }

    const frozen = seal ? yield* bureau.settingsLine(seal.id) : Option.none();

    const line = Option.isSome(frozen)
      ? frozen.value
      : yield* unfrozen(event, seal);

    if (line) {
      event.system.push({
        text: `[directorate settings] ${line}`,
        type: "text",
      });
    }
  });

  // Session prefix & lockdown: keep event.system and event.tools invariant across normal and drain so KV-cache prefixes
  // stay intact (tool results already append [DIRECTORATE // EVACUATION] at the tail); strip tools and push a lockdown
  // notice only once locked. Every request kind gets the same tools so compaction/generate keep the cache prefix too.
  for (const kind of ["context", "compaction", "generate"] as const) {
    yield* host.session.hook(
      kind,
      hook(kind, function* onSessionHook(event) {
        if (yield* withholdHarness(event)) {
          return;
        }

        // A Directorate agent's review the hook could not tell within its deadline (no live review here answered, and the
        // host or the disk did not in time): the request is built conservatively, as at lockdown, for this request only.
        const found = yield* routing
          .hinted(event.sessionID)
          .pipe(
            Effect.asSome,
            pastHookDeadline(
              Option.none<Seal | undefined>(),
              "the request offers only the tools kept at lockdown"
            )
          );

        if (Option.isNone(found)) {
          yield* restrictUnconfirmedRequest(event);

          return;
        }

        const seal = found.value;

        yield* settingsLine(event, seal);

        if (!seal) {
          return;
        }

        yield* lockdown(event, seal);
      })
    );
  }
});
