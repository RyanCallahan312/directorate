import { Effect, Ref, Scope } from "effect";
import { SecureRandom } from "effect/crypto";

import { ActivationIdSchema } from "#platform/activation-id.ts";
import { ChangeBulletin, WriterClaims } from "#platform/claims.ts";
import { activationRegistration } from "#platform/mailroom/activation/registration.ts";
import { postedWorkIn } from "#platform/mailroom/posted-work.ts";
import { RequestIdSchema } from "#platform/mailroom/reply-channel.ts";

export const activationScopes = Effect.gen(function* allocateScopes() {
  const claims = yield* WriterClaims;
  const bulletin = yield* ChangeBulletin;
  const random = yield* SecureRandom.SecureRandom;
  const epoch = ActivationIdSchema.make(yield* random.uuidV4());
  const root = yield* Scope.make();
  const afterDrain = yield* Scope.make();
  const lifetime = yield* Scope.make();
  const deadLetterCount = yield* Ref.make(0);
  const registration = yield* activationRegistration;
  const postedWork = yield* postedWorkIn(root);

  let count = 0;
  const nextId = () => RequestIdSchema.make(`${epoch}:${(count += 1)}`);

  return {
    afterDrain,
    bulletin,
    claims,
    deadLetterCount,
    epoch,
    lifetime,
    nextId,
    postedWork,
    registration,
    root,
  };
}).pipe(Effect.withSpan("Directorate.activationScopes"));

export type ActivationScopes = Effect.Success<typeof activationScopes>;

export type ActivationRuntime = Readonly<
  Pick<
    ActivationScopes,
    | "bulletin"
    | "claims"
    | "deadLetterCount"
    | "epoch"
    | "nextId"
    | "postedWork"
    | "registration"
    | "root"
  > &
    Record<"refusing", Effect.Effect<boolean>>
>;
