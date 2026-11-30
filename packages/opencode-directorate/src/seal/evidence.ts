import { Effect, Option, Result, Schema } from "effect";

import type { Entry } from "../feature/ledger/entry.ts";
import { IO_CONCURRENCY } from "../platform/platform.ts";
import { linesOf, NotInSeal, readable } from "./content.ts";
import type { Withheld } from "./content.ts";
import type { Seal } from "./record.ts";
import type { Side } from "./region.ts";
import { LineRef } from "./repo-path.ts";

const isUrl = (ref: string) => /^https?:\/\//u.test(ref.trim());

/** Evidence refs that do not fit the sealed files, each with its reason. */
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

/**
 * URLs pass as-is; a path:line or path:start-end ref (decoded by LineRef) must fit the file on the sealed side or,
 * failing that, the base. Returns the refs in normal form, or fails with every bad ref at once.
 */
export const checkEvidence = Effect.fn("Directorate.checkEvidence")(
  function* checkEvidence(seal: Seal, refs: readonly string[]) {
    // Each ref passes or is rejected with its reason; a file that could not be read fails the whole check instead.
    const checked = yield* Effect.forEach(
      refs,
      (raw) => {
        const ref = raw.trim();

        if (isUrl(ref)) {
          return Effect.succeed(Result.succeed(ref));
        }

        const rejected = (e: Schema.SchemaError | NotInSeal | Withheld) =>
          Effect.succeed(Result.fail(`${ref}: ${e.message}`));

        return Effect.gen(function* checkReference() {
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

          // When neither side fits, the sealed side's reason is the one to report.
          const orBase = (error: NotInSeal | Withheld) =>
            fits("old").pipe(
              Effect.catchTags({
                NotInSeal: () => Effect.fail(error),
                Withheld: () => Effect.fail(error),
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
      },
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

/** Files an entry rests on: its anchor and every path:line ref in its evidence and verdicts. */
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
