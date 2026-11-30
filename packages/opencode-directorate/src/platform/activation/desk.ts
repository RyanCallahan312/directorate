import { Context } from "effect";
import type { Effect } from "effect";

export const activationDesk = (drain: Effect.Effect<void>) => ({ drain });

export class ActivationDesk extends Context.Service<
  ActivationDesk,
  ReturnType<typeof activationDesk>
>()("directorate/ActivationDesk") {}
