import { Context } from "effect";
import type { Effect } from "effect";

export class HoldingLoss extends Context.Service<
  HoldingLoss,
  Effect.Effect<void>
>()("directorate/HoldingLoss") {}
