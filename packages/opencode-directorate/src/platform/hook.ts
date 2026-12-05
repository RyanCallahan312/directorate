import { Effect } from "effect";
import type { Context } from "effect";

import { warnUnlessInterrupted } from "#platform/error.ts";
import { asHook } from "#platform/hook-deadline.ts";

export const wrapHostHook =
  <R>(services: Context.Context<R>, serving: () => Effect.Effect<boolean>) =>
  <A>(name: string, body: (event: A) => Effect.fn.Return<void, Error, R>) => {
    const run = Effect.fn(`Directorate.${name}`)(body);

    return (event: A) =>
      asHook(
        serving().pipe(
          Effect.flatMap((enabled) =>
            enabled
              ? run(event).pipe(Effect.provideContext(services))
              : Effect.void
          )
        )
      ).pipe(warnUnlessInterrupted(name));
  };
