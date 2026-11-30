import { Context } from "effect";
import type { Effect } from "effect";

import type { RequestId } from "../reply-channel.ts";
import type {
  AttemptSchema,
  FreshSchema,
  OfferSchema,
  Settled,
} from "./protocol.ts";

/**
 * What a Pump's effects reach outside its context: the claim, the actor it fronts and that actor's Scope, the queued
 * entries' bodies and their callers' Deferreds, and why it failed, if it did. Each Pump has its own.
 */
export class PumpDesk extends Context.Service<
  PumpDesk,
  {
    readonly answer: (id: RequestId) => Effect.Effect<boolean>;
    readonly attempt: (
      holder: string
    ) => Effect.Effect<typeof AttemptSchema.Type>;
    readonly cancel: (id: RequestId) => Effect.Effect<void>;
    readonly flush: (flush: boolean) => Effect.Effect<void>;
    readonly fresh: (id: RequestId) => Effect.Effect<typeof FreshSchema.Type>;
    readonly hydrate: (holder: string) => Effect.Effect<boolean>;
    readonly idle: (capped: boolean) => Effect.Effect<void>;
    readonly offer: (id: RequestId) => Effect.Effect<typeof OfferSchema.Type>;
    readonly settle: (
      ids: readonly RequestId[],
      outcome: Settled
    ) => Effect.Effect<void>;
    readonly stop: (holder: string) => Effect.Effect<void>;
    readonly wait: (holder: string) => Effect.Effect<void>;
  }
>()("directorate/PumpDesk") {}
