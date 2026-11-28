// The Liaison's `[directorate settings]` system line: configured defaults on every turn, frozen per open review so
// mid-review edits to directorate.json never change the prompt prefix.
import type { SessionContext } from "@opencode/plugin/effect/session";
import { Effect, Function } from "effect";

import { Host } from "../../platform/platform.ts";
import type { Seal } from "../../seal/record.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { Sessions } from "../../seal/seal.ts";
import { agentNamed, Liaison } from "../agents/agent.ts";
import { describe } from "./file.ts";
import { SettingsStore } from "./store.ts";

export const settingsLines = Effect.fnUntraced(function* settingsLines() {
  const host = yield* Host;
  const sessions = yield* Sessions;
  const settings = yield* SettingsStore;

  /**
   * Each open review's `[directorate settings]` line, so mid-review file edits never bust the KV-cache prefix. The first
   * successful read is kept (no line included) until the review is reported; a plugin reload reads the file again.
   */
  const frozen = yield* sessions.memo<string | undefined>();

  /** The configured defaults for the session's directory, frozen for its seal if it has one. */
  const read = Effect.fnUntraced(function* read(
    event: SessionContext,
    seal: Seal | undefined
  ) {
    const directory =
      seal?.repo ??
      (yield* sessions.directory(event.sessionID)) ??
      host.location.directory;

    const line = settings
      .load(directory)
      .pipe(Effect.map((loaded) => describe(loaded.effective)));

    // A read failure may be transient: shown for this request, but not frozen, so the next request reads again.
    return yield* (seal ? frozen(seal.id, line) : line).pipe(
      Effect.catch((error) => Effect.succeed(`unreadable: ${error.message}`))
    );
  });

  /** A reported seal's line is freed when its review is reported (Sessions.close); nothing is left to forget here. */
  const forget: (sealId: SealId) => void = Function.constVoid;

  return {
    forget,
    push: Effect.fnUntraced(function* push(
      event: SessionContext,
      seal: Seal | undefined
    ) {
      if (agentNamed(event.agent) !== Liaison) {
        return;
      }

      const line = yield* read(event, seal);

      if (line) {
        event.system.push({
          text: `[directorate settings] ${line}`,
          type: "text",
        });
      }
    }),
  };
});
