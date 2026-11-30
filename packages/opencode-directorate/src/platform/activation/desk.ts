import { Context } from "effect";
import type { Effect } from "effect";

/** What the activation's effects reach: every Office's drain. */
export const activationDesk = (drain: Effect.Effect<void>) => ({ drain });

export class ActivationDesk extends Context.Service<
  ActivationDesk,
  ReturnType<typeof activationDesk>
>()("directorate/ActivationDesk") {}
