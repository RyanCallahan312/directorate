import { Context } from "effect";
import type { AnyActorLogic } from "xstate";

import type { bindPumpDesk } from "#platform/mailroom/pump/runtime.ts";

export class PumpDesk extends Context.Service<
  PumpDesk,
  ReturnType<typeof bindPumpDesk<AnyActorLogic, unknown, unknown, never>>
>()("directorate/PumpDesk") {}
