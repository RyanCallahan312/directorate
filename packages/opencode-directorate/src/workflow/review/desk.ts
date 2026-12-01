import { Context } from "effect";
import type { Effect, Option } from "effect";

import type { RequestId } from "../../platform/platform.ts";
import type { EpochMillis } from "../../platform/stored.ts";
import type { SealId } from "../../seal/seal-id.ts";
import type {
  DoorJob,
  FilingRequest,
  LineAnswerSchema,
  RefreshRequest,
  Transacted,
} from "./protocol.ts";

export class ReviewDesk extends Context.Service<
  ReviewDesk,
  {
    readonly cancel: (requestId: RequestId) => Effect.Effect<void>;
    readonly file: (
      sealId: SealId,
      request: FilingRequest | undefined
    ) => Effect.Effect<Transacted>;
    readonly line: (
      answer: typeof LineAnswerSchema.Type
    ) => Effect.Effect<void>;
    readonly loadedAt: () => typeof EpochMillis.Type;
    readonly refresh: (
      sealId: SealId,
      request: RefreshRequest | undefined
    ) => Effect.Effect<Transacted>;
    readonly take: (
      requestId: RequestId
    ) => Effect.Effect<Option.Option<DoorJob>>;
  }
>()("directorate/ReviewDesk") {}
