import type { Plugin } from "@opencode/plugin/effect";
import { Context, Effect } from "effect";

export class Host extends Context.Service<Host, Plugin.Context>()(
  "directorate/Host"
) {}

export const ActivationAdmission = Context.Reference<{
  readonly admit: () => Effect.Effect<void, Error>;
  readonly serving: () => Effect.Effect<boolean>;
}>("directorate/Gate", {
  defaultValue: () => ({
    admit: () => Effect.void,
    serving: () => Effect.succeed(true),
  }),
});
