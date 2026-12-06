import { Context, Schema } from "effect";
import type { Effect, Stream } from "effect";

import type { CallId, SessionId } from "#platform/host-id.ts";
import type { MailroomError } from "#platform/platform.ts";
import type { Records } from "#records/records.ts";
import { PhaseSchema } from "#review/window.ts";
import { Seal } from "#seal/record.ts";
import type { SealId } from "#seal/seal-id.ts";

export const ObservedSchema = Schema.Struct({ phase: PhaseSchema, seal: Seal });

interface LaunchOriginsService {
  readonly launch: (
    call: CallId,
    seal: SealId,
    parent: SessionId
  ) => Effect.Effect<void>;
  readonly launchesBy: (
    parent: SessionId
  ) => Effect.Effect<ReadonlySet<SealId>>;
  readonly lingering: (sealId: SealId) => Effect.Effect<boolean>;
  readonly takeOrigin: (call: CallId) => Effect.Effect<SealId | undefined>;
}

export class LaunchOrigins extends Context.Service<
  LaunchOrigins,
  LaunchOriginsService
>()("directorate/LaunchOrigins") {}

type Store = Records["Service"];

interface ReviewObservationService {
  readonly states: (sealId: SealId) => Stream.Stream<readonly string[]>;
  readonly observe: (
    sealId: SealId
  ) => Stream.Stream<
    typeof ObservedSchema.Type,
    Effect.Error<ReturnType<Store["open"]>> | MailroomError
  >;
}

export class ReviewObservation extends Context.Service<
  ReviewObservation,
  ReviewObservationService
>()("directorate/ReviewObservation") {}
