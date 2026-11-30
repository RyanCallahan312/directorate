import { Clock, DateTime, Duration, Effect, Result, Schema } from "effect";

import type { SessionId } from "../../platform/host-id.ts";
import {
  actorFromToolContext,
  optional,
  str,
} from "../../platform/platform.ts";
import type { DefineTool, Host } from "../../platform/platform.ts";
import { ReportPublication, sealIdOf } from "../../records/records.ts";
import { Seal } from "../../seal/record.ts";
import type { SealId } from "../../seal/seal-id.ts";
import {
  changesSinceSeal,
  currentFingerprint,
  FreshnessUnchecked,
  ProtocolHold,
  ReviewDoor,
  ToolCall,
} from "../../seal/seal.ts";
import type { Current, ProseSchema } from "../../seal/seal.ts";
import { abandoned, AbandonRefused } from "../../workflow/review/custody.ts";
import { budget, GRACE_MS } from "../../workflow/review/window.ts";
import { Liaison } from "../agents/agent.ts";
import type { Ledger } from "../ledger/entry.ts";
import {
  assess,
  directiveFiled,
  freshnessChecked,
  pushedBack,
} from "./directive.ts";
import type { Freshness } from "./directive.ts";
import { heldAfterFreshness, heldBeforeFreshness } from "./gates.ts";
import { ReportSchema } from "./render.ts";

type CurrentCheck = Result.Result<
  Current,
  Effect.Error<ReturnType<typeof currentFingerprint>>
>;

const ReportedSchema = Schema.Struct({
  md: Schema.String,
  seal: Schema.UndefinedOr(Seal),
});

type Reported = typeof ReportedSchema.Type;

const shown = (reported: Reported): Result.Result<Reported, ProtocolHold> =>
  Result.succeed(reported);

const heldBack = (hold: ProtocolHold): Result.Result<Reported, ProtocolHold> =>
  Result.fail(hold);

const FilingSchema = Schema.Struct({
  approach: ReportSchema.fields.approach,
  auto: Schema.optionalKey(Schema.Boolean),
  extraReasons: Schema.optionalKey(Schema.Array(Schema.String)),
  synthesis: ReportSchema.fields.synthesis,
});

const FRESHNESS_ENUMERATION_LIMIT = Duration.seconds(20);

const observeFilingFreshness = (seal: Seal, cur: CurrentCheck) =>
  Result.match(cur, {
    onFailure: (e) => Effect.succeed<Freshness>({ unverified: e.message }),
    onSuccess: (c) =>
      c.fingerprint === seal.fingerprint
        ? Effect.succeed<Freshness>({})
        : changesSinceSeal(seal, c).pipe(
            Effect.timeoutOrElse({
              duration: FRESHNESS_ENUMERATION_LIMIT,
              orElse: () =>
                Effect.fail(
                  new FreshnessUnchecked({
                    message: "listing changed files timed out after 20s",
                  })
                ),
            }),
            Effect.match({
              onFailure: (e): Freshness => ({
                stale: ["(changes not enumerated)"],
                unverified: e.message,
              }),
              onSuccess: ({ listed }): Freshness => ({
                stale: listed.length ? listed : ["(fingerprint changed)"],
              }),
            })
          ),
  });

export const finalize = Effect.fn("Directorate.finalize")(function* finalize(
  seal: Seal,
  ledger: Ledger,
  opts: typeof FilingSchema.Type,
  cur?: CurrentCheck
) {
  const { stale, unverified } = yield* observeFilingFreshness(
    seal,
    cur ?? (yield* Effect.result(currentFingerprint(seal)))
  );

  const assessed = freshnessChecked(seal, { stale, unverified });
  const { phase } = yield* budget(seal.window);

  const directive = assess(
    assessed,
    ledger,
    { stale, unverified },
    phase
  ).forFiling(opts.auto, opts.extraReasons ?? []);

  const md = directive.markdown({
    approach: opts.approach,
    ledger,
    seal: assessed,
    synthesis: opts.synthesis,
  });

  const reported = directiveFiled(
    assessed,
    directive,
    yield* DateTime.now,
    opts.auto
  );

  return { md, seal: reported };
});

interface FilingReview<E> {
  readonly ledger: Effect.Effect<Ledger, E>;
  readonly seal: Seal;
}

const UNATTENDED_GRACE = Duration.millis(GRACE_MS);

export const fileUnattended = Effect.fn("Directorate.fileUnattended")(
  function* fileUnattended<E>(
    review: FilingReview<E>,
    reason: string,
    abandonedBy?: SessionId
  ) {
    const { seal } = review;

    if (abandonedBy && seal.ownerSession !== abandonedBy) {
      return yield* new AbandonRefused({ seal: seal.id });
    }

    if (
      !abandonedBy &&
      (yield* Clock.currentTimeMillis) <
        DateTime.toEpochMillis(seal.deadline) +
          Duration.toMillis(UNATTENDED_GRACE)
    ) {
      return { out: undefined };
    }

    const directive = yield* finalize(
      abandonedBy ? abandoned(seal) : seal,
      yield* review.ledger,
      { auto: true, extraReasons: [reason] }
    );

    return { out: directive, report: directive.md, seal: directive.seal };
  }
);

export const issueDirective = Effect.fn("Directorate.issueDirective")(
  function* issueDirective<E>(
    review: FilingReview<E>,
    prose: typeof ProseSchema.Type
  ) {
    const { seal } = review;

    if (seal.reportedAt) {
      return {
        out: shown({
          md: yield* (yield* ReportPublication).readReport(seal.id),
          seal: undefined,
        }),
      };
    }

    const ledger = yield* review.ledger;
    const { phase } = yield* budget(seal.window);

    const heldRevision = ({
      message,
      remembered,
    }: NonNullable<ReturnType<typeof heldBeforeFreshness>>) => ({
      out: heldBack(new ProtocolHold({ message })),
      seal: pushedBack(seal, remembered),
    });

    const held = heldBeforeFreshness(seal, phase);

    if (held) {
      return heldRevision(held);
    }

    const cur = yield* Effect.result(currentFingerprint(seal));

    const heldAfter = heldAfterFreshness(
      seal,
      ledger,
      phase,
      Result.isSuccess(cur) ? cur.success : undefined
    );

    if (heldAfter) {
      return heldRevision(heldAfter);
    }

    const reported = yield* finalize(
      seal,
      ledger,
      { approach: prose.approach, synthesis: prose.synthesis },
      cur
    );

    return {
      out: shown(reported),
      report: reported.md,
      seal: reported.seal,
    };
  }
);

export const registerReport = Effect.fnUntraced(function* registerReport() {
  const door = yield* ReviewDoor;

  const autoReport = Effect.fn("Directorate.autoReport")(function* autoReport(
    id: SealId,
    reason: string,
    abandonedBy?: SessionId
  ) {
    yield* door.autoReport(id, reason, abandonedBy);
  });

  const reportTool = (tool: DefineTool<Host>) => {
    tool({
      description:
        "Issue the final Directorate Directive. Protocol gates push back once for each new gap (unread regions, missing Seats, subagents still running, containment drift, unverified entries); calling again proceeds and records the gap. Renders the directive from the dossier: only verified entries become findings. Output the returned markdown verbatim.",
      *execute(input, c, name) {
        const md = yield* door.report(
          yield* sealIdOf(input.seal, "door"),
          ToolCall.make({
            actor: actorFromToolContext(c),
            callers: "owner",
            lockdown: "exempt",
            reported: "shown",
            tool: name,
          }),
          { approach: input.approach, synthesis: input.synthesis }
        );

        return { content: md };
      },
      input: Schema.Struct({
        approach: optional(
          str.annotate({
            description:
              "1–3 sentences: does the overall approach fit the goal?",
          })
        ),
        seal: str,
        synthesis: optional(
          str.annotate({
            description:
              "Optional: shared root causes, how fixes interact, order of work. No new claims.",
          })
        ),
      }),
      lockdown: [Liaison],
      name: "directorate_report",
    });
  };

  return { autoReport, reportTool };
});
