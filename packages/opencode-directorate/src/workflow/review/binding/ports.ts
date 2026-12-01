import { Context, Effect, Exit } from "effect";

import type { registerReport } from "../../../feature/report/report.ts";
import type { SessionId } from "../../../platform/host-id.ts";
import type { RequestId } from "../../../platform/platform.ts";
import type { Channel } from "../../../platform/reply-channel.ts";
import type { Seal } from "../../../seal/record.ts";
import type { SealId } from "../../../seal/seal-id.ts";
import type { ReviewScope } from "../request.ts";
import type { ShipId } from "../ship-link.ts";

export type AutoReporter = Effect.Success<
  ReturnType<typeof registerReport>
>["autoReport"];

export type Sealed = (
  seal: Seal,
  shipID?: ShipId,
  scope?: ReviewScope
) => Effect.Effect<void>;

export class BindingReplies extends Context.Service<
  BindingReplies,
  Channel<string, Error>
>()("directorate/BindingReplies") {}

export class RetireReplacedReview extends Context.Service<
  RetireReplacedReview,
  AutoReporter
>()("directorate/RetireReplacedReview") {}

export class NotifySealedShip extends Context.Service<
  NotifySealedShip,
  Sealed
>()("directorate/NotifySealedShip") {}

export class DetachedBindingMarker extends Context.Service<
  DetachedBindingMarker,
  {
    readonly clearMarker: (
      session: SessionId,
      seal: SealId
    ) => Effect.Effect<void>;
  }
>()("directorate/DetachedBindingMarker") {}

export const answerStart = (
  requestId: RequestId | undefined,
  exit: Exit.Exit<string, Error>
) =>
  requestId === undefined
    ? Effect.void
    : BindingReplies.use((starts) => starts.reply(requestId, exit)).pipe(
        Effect.asVoid
      );

export const answering = <A, E extends Error, R>(
  requestId: RequestId | undefined,
  step: Effect.Effect<A, E, R>
) =>
  step.pipe(
    Effect.tapError((failure) => answerStart(requestId, Exit.fail(failure)))
  );
