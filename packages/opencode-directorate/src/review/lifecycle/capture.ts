import { DateTime, Effect, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";

import { Actor } from "#agents/agent.ts";
import { GitCommands, Host, ProcessIdentity } from "#platform/platform.ts";
import { emptyLedger } from "#records/records.ts";
import { initialCustody } from "#review/custody.ts";
import { intentStage, Stage0RequestSchema } from "#review/intent-stage.ts";
import { Window } from "#review/window.ts";
import { Seal } from "#seal/record.ts";
import { SealIdSchema } from "#seal/seal-id.ts";
import {
  capture,
  resolveEnds,
  retryCaptureOnDrift,
  withDeltaNode,
} from "#seal/seal.ts";
import { Target } from "#seal/target.ts";
import { FrozenProfileSchema } from "#settings/file.ts";

export const sealId = Effect.fnUntraced(function* sealId(
  createdAt: DateTime.Utc
) {
  const suffix = Hex.encode(
    yield* (yield* SecureRandom.SecureRandom).randomBytes(3)
  );

  return SealIdSchema.make(
    `directorate-${DateTime.formatIso(createdAt)
      .replaceAll(/[-:TZ.]/gu, "")
      .slice(0, 14)}-${suffix}`
  );
});

export const hostDirectory = Effect.serviceOption(Host).pipe(
  Effect.map((h) => Option.getOrUndefined(h)?.location.directory)
);

const SealRequestSchema = Schema.Struct({
  budgetMinutes: Schema.optional(Schema.Finite),
  id: Schema.optional(SealIdSchema),
  intent: Stage0RequestSchema,
  lensesOff: Schema.optional(Schema.Array(Schema.String)),
  profile: FrozenProfileSchema,
  owner: Schema.optionalKey(Actor),
  panel: Schema.optional(Schema.Array(Schema.String)),
  question: Schema.optional(Schema.String),
  repo: Schema.String,
  target: Schema.toEncoded(Target),
});

export const prepareFreshCapture = Effect.fn("Directorate.sealing")(
  function* prepareFreshCapture(
    input: typeof SealRequestSchema.Type,
    beforeCapture?: () => Effect.Effect<void>
  ) {
    const top = yield* (yield* GitCommands).root(input.repo);
    const host = yield* hostDirectory;
    const { pid } = yield* ProcessIdentity;
    const createdAt = yield* DateTime.now;
    const id = input.id ?? (yield* sealId(createdAt));

    const panel =
      input.panel !== undefined && input.panel.length > 0
        ? [...new Set(input.panel)]
        : undefined;

    const window = Window.open(
      createdAt,
      input.budgetMinutes ??
        (panel
          ? input.profile.panel.budget_minutes
          : input.profile.budget_minutes)
    );

    return {
      attempt: Effect.gen(function* attempt() {
        const ends = yield* resolveEnds(top, Target.make(input.target));

        const sealed = yield* capture(
          Seal.open(
            {
              baseSha: ends.baseSha,
              baseTip: ends.baseTip,
              description: ends.description,
              headSha: ends.headSha,
              id,
              lensesOff: input.lensesOff,
              mode: input.profile.policy,
              panel,
              profile: input.profile,
              postImage: ends.postImage,
              question: input.question,
              repo: top,
              target: ends.target,
            },
            window,
            initialCustody(input.owner, host, pid)
          ),
          beforeCapture
        );

        const { seal: captured } = yield* withDeltaNode(sealed);

        const seal = yield* intentStage(captured, input.intent, input.target);

        return { ledger: emptyLedger, out: seal, seal };
      }).pipe(
        retryCaptureOnDrift(
          "Files kept changing while sealing (3 attempts). Wait until edits stop, then seal again."
        )
      ),
      id,
    };
  }
);
