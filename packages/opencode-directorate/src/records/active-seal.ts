import { Context, Schema } from "effect";
import type { Effect } from "effect";

import type { SessionId } from "../platform/host-id.ts";
import type { Seal } from "../seal/record.ts";
import { SealIdSchema } from "../seal/seal-id.ts";
import type { SealId } from "../seal/seal-id.ts";

export class SealUnavailable extends Schema.TaggedError<
  SealUnavailable,
  { readonly brand: unique symbol }
>()("SealUnavailable", { message: Schema.String, seal: SealIdSchema }) {}

export class ActiveSeal extends Context.Service<
  ActiveSeal,
  {
    readonly active: (sessionID: SessionId) => Effect.Effect<Seal | undefined>;
    readonly claimed: (sealId: SealId) => Effect.Effect<boolean>;
    readonly directory: (
      sessionID: SessionId
    ) => Effect.Effect<string | undefined>;
    readonly quiesced: <A, E, R>(
      sealId: SealId,
      body: Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | SealUnavailable, R>;
  }
>()("directorate/ActiveSeal") {}
