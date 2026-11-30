import { Effect } from "effect";

import { recording } from "./recording.ts";
import { worldFor } from "./world.ts";

const intent = (id: string) => ({
  boot: "0dc841be-9f3f-42da-944c-a3eca8866b5d",
  id: "e3ec9882-5795-4b47-92c1-f3ececf3a7c7",
  inbox: { continuation: false, id },
  reason: "Could not send the ship prompt.",
  startedAt: 0,
  status: "paused",
});

export const recordShipIssues = (ids: readonly [string, string]) =>
  Effect.runPromise(
    Effect.gen(function* recordIssues() {
      const trace = recording();

      const roots = {
        home: "/home",
        repo: "/repo",
        state: "/state",
        world: "/",
      };

      const { context } = yield* worldFor(roots, trace, () => 0).activate;

      yield* context.storage.set("ship:ses_one", intent(ids[0]));
      yield* context.storage.set("ship:ses_one", intent(ids[0]));
      yield* context.storage.set("ship:ses_two", intent(ids[1]));

      return trace;
    })
  );
