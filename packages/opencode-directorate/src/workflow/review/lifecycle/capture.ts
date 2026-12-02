import { DateTime, Effect, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";

import { Actor } from "../../../feature/agents/agent.ts";
import { Ledger } from "../../../feature/ledger/entry.ts";
import {
  GitCommands,
  Host,
  ProcessIdentity,
} from "../../../platform/platform.ts";
import { emptyLedger } from "../../../records/records.ts";
import { Seal } from "../../../seal/record.ts";
import { SealIdSchema } from "../../../seal/seal-id.ts";
import {
  capture,
  resolveEnds,
  retryCaptureOnDrift,
} from "../../../seal/seal.ts";
import { Target } from "../../../seal/target.ts";
import { initialCustody } from "../custody.ts";
import { DEFAULT_BUDGET, ModeSchema, PANEL_BUDGET_FACTOR } from "../request.ts";
import { Window } from "../window.ts";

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
  lensesOff: Schema.optional(Schema.Array(Schema.String)),
  mode: ModeSchema,
  owner: Schema.optionalKey(Actor),
  panel: Schema.optional(Schema.Array(Schema.String)),
  question: Schema.optional(Schema.String),
  repo: Schema.String,
  target: Schema.toEncoded(Target),
});

const OpenedSchema = Schema.Struct({ ledger: Ledger, seal: Seal });

export type Opened<A> = typeof OpenedSchema.Type & { readonly out: A };

export type CaptureAttempt<A, E, R = never> = Effect.Effect<Opened<A>, E, R>;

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
    const panel = input.panel?.length ? [...new Set(input.panel)] : undefined;

    const window = Window.open(
      createdAt,
      input.budgetMinutes ??
        DEFAULT_BUDGET[input.mode] * (panel ? PANEL_BUDGET_FACTOR : 1)
    );

    return {
      attempt: Effect.gen(function* attempt() {
        const ends = yield* resolveEnds(top, Target.make(input.target));

        const seal = yield* capture(
          Seal.open(
            {
              baseSha: ends.baseSha,
              baseTip: ends.baseTip,
              description: ends.description,
              headSha: ends.headSha,
              id,
              lensesOff: input.lensesOff,
              mode: input.mode,
              panel,
              postImage: ends.postImage,
              question: input.question,
              repo: top,
              target: ends.target,
            },
            window,
            initialCustody(input.owner, host, pid)
          ),
          ends.scope,
          beforeCapture
        );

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
