import { Effect, Option, Result, Schema } from "effect";

import type { Entry } from "#ledger/entry.ts";
import { IO_CONCURRENCY } from "#platform/platform.ts";
import { linesOf, NotInSeal, readable } from "#seal/content.ts";
import type { Withheld } from "#seal/content.ts";
import type { Seal } from "#seal/record.ts";
import type { Side } from "#seal/region.ts";
import { LineRef } from "#seal/repo-path.ts";

const isUrl = (ref: string) => /^https?:\/\//u.test(ref.trim());

class EvidenceRejected extends Schema.TaggedError<
  EvidenceRejected,
  { readonly brand: unique symbol }
>()("EvidenceRejected", { problems: Schema.Array(Schema.String) }) {
  override get message() {
    return `Rejected evidence: ${this.problems.join("; ")}`;
  }
}

const decodeLineRef = Schema.decodeUnknownEffect(LineRef);
const encodeLineRef = Schema.encodeEffect(LineRef);

const checkReference = (seal: Seal, raw: string) => {
  const ref = raw.trim();

  if (isUrl(ref)) {
    return Effect.succeed(Result.succeed(ref));
  }

  const rejected = (e: Schema.SchemaError | NotInSeal | Withheld) =>
    Effect.succeed(Result.fail(`${ref}: ${e.message}`));

  return Effect.gen(function* checkLineReference() {
    const r = yield* decodeLineRef(ref);

    const fits = (side: Side) =>
      readable(seal, r.path, side).pipe(
        Effect.flatMap(({ content }) => {
          const n = linesOf(content).length;

          return r.end <= n
            ? Effect.void
            : Effect.fail(
                new NotInSeal({
                  message: `line outside file (${n} lines)`,
                })
              );
        })
      );

    const orBase = (sealedError: NotInSeal | Withheld) =>
      fits("old").pipe(
        Effect.catchTags({
          NotInSeal: () => Effect.fail(sealedError),
          Withheld: () => Effect.fail(sealedError),
        })
      );

    yield* fits("new").pipe(
      Effect.catchTags({ NotInSeal: orBase, Withheld: orBase })
    );

    return Result.succeed(yield* encodeLineRef(r).pipe(Effect.orDie));
  }).pipe(
    Effect.catchTags({
      NotInSeal: rejected,
      SchemaError: rejected,
      Withheld: rejected,
    })
  );
};

export const checkEvidence = Effect.fn("Directorate.checkEvidence")(
  function* checkEvidence(seal: Seal, refs: readonly string[]) {
    const checked = yield* Effect.forEach(
      refs,
      (ref) => checkReference(seal, ref),
      { concurrency: IO_CONCURRENCY }
    );

    const problems = checked.flatMap((r) =>
      Result.isFailure(r) ? [r.failure] : []
    );

    if (problems.length) {
      return yield* new EvidenceRejected({ problems });
    }

    return checked.flatMap((r) => (Result.isSuccess(r) ? [r.success] : []));
  }
);

const refFile = Schema.decodeUnknownOption(LineRef);

export const depsOf = (e: Entry) =>
  new Set([
    e.anchor.path,
    ...[...e.evidence, ...e.verdicts.flatMap((v) => v.evidence)].flatMap(
      (ref) =>
        isUrl(ref)
          ? []
          : Option.toArray(Option.map(refFile(ref), (r) => r.path))
    ),
  ]);
