// Filing the Directive: directorate_report through its protocol gates, and automatic reporting for abandoned or expired
// reviews. Either way the report is rendered and saved once, and the seal is reported from then on.
import { Clock, DateTime, Duration, Effect, Result, Schema } from "effect";

import type { SessionId } from "../../platform/host-id.ts";
import { actor, optional, str } from "../../platform/platform.ts";
import type { DefineTool, Host } from "../../platform/platform.ts";
import { Records, sealIdOf } from "../../records/records.ts";
import { Seal } from "../../seal/record.ts";
import type { SealId } from "../../seal/seal-id.ts";
import {
  changesSinceSeal,
  currentFingerprint,
  FreshnessUnchecked,
  ProtocolHold,
  Sessions,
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

/** A freshness check's outcome: the target's current ends, or why they could not be told. */
type CurrentCheck = Result.Result<
  Current,
  Effect.Error<ReturnType<typeof currentFingerprint>>
>;

/** What directorate_report answers: the report, and the seal it reported now (none if the seal was reported before). */
const ReportedSchema = Schema.Struct({
  md: Schema.String,
  seal: Schema.UndefinedOr(Seal),
});

type Reported = typeof ReportedSchema.Type;

/** directorate_report's answer: the report shown. */
const shown = (reported: Reported): Result.Result<Reported, ProtocolHold> =>
  Result.succeed(reported);

/** directorate_report's answer: a gate held. */
const heldBack = (hold: ProtocolHold): Result.Result<Reported, ProtocolHold> =>
  Result.fail(hold);

/** How a Directive is filed: with the Liaison's prose, or unattended (`auto`) with the reasons it was filed without it. */
const FilingSchema = Schema.Struct({
  approach: ReportSchema.fields.approach,
  auto: Schema.optionalKey(Schema.Boolean),
  extraReasons: Schema.optionalKey(Schema.Array(Schema.String)),
  synthesis: ReportSchema.fields.synthesis,
});

/** What changed since the seal; failures to check are reported as unverified, never raised. */
const freshness = (seal: Seal, cur: CurrentCheck) =>
  Result.match(cur, {
    onFailure: (e) => Effect.succeed<Freshness>({ unverified: e.message }),
    onSuccess: (c) =>
      c.fingerprint === seal.fingerprint
        ? Effect.succeed<Freshness>({})
        : changesSinceSeal(seal, c).pipe(
            Effect.timeoutOrElse({
              duration: 20_000,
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

/**
 * Renders the report and the reported seal, for the door to save together; the seal is reported from then on. `cur` is
 * the freshness check the caller already ran, if any.
 */
export const finalize = Effect.fn("Directorate.finalize")(function* finalize(
  seal: Seal,
  ledger: Ledger,
  opts: typeof FilingSchema.Type,
  cur?: CurrentCheck
) {
  const { stale, unverified } = yield* freshness(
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

/** The review a filing transition reads, as the door hands it over: the seal as loaded and its ledger when asked for. */
interface FilingReview<E> {
  readonly ledger: Effect.Effect<Ledger, E>;
  readonly seal: Seal;
}

const UNATTENDED_GRACE = Duration.millis(GRACE_MS);

/**
 * Unattended filing, the door transition: the review was abandoned for a new one by `abandonedBy` (who must own it),
 * or is past its deadline and the grace period, checked again now. Files with the Directorate's own `reason`; hands back
 * nothing while the grace period runs.
 */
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

/**
 * The Liaison's filing, the door transition: a reported seal shows its saved report; otherwise the gates before the
 * freshness check, the check, the gates after it, and then the Directive with the Liaison's `prose`. A gate that holds
 * remembers its gaps on the seal and answers ProtocolHold.
 */
export const issueDirective = Effect.fn("Directorate.issueDirective")(
  function* issueDirective<E>(
    review: FilingReview<E>,
    prose: typeof ProseSchema.Type
  ) {
    const { seal } = review;

    // A reported seal shows its saved report to anyone allowed to ask.
    if (seal.reportedAt) {
      return {
        out: shown({
          md: yield* (yield* Records).readReport(seal.id),
          seal: undefined,
        }),
      };
    }

    const ledger = yield* review.ledger;
    const { phase } = yield* budget(seal.window);

    /** The gate's gaps are remembered on the seal; the Liaison reads why, and calling again proceeds. */
    const pushBack = ({
      message,
      remembered,
    }: NonNullable<ReturnType<typeof heldBeforeFreshness>>) => ({
      out: heldBack(new ProtocolHold({ message })),
      seal: pushedBack(seal, remembered),
    });

    const held = heldBeforeFreshness(seal, phase);

    if (held) {
      return pushBack(held);
    }

    const cur = yield* Effect.result(currentFingerprint(seal));

    const heldAfter = heldAfterFreshness(
      seal,
      ledger,
      phase,
      Result.isSuccess(cur) ? cur.success : undefined
    );

    if (heldAfter) {
      return pushBack(heldAfter);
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

/**
 * Directive filing for this plugin instance: directorate_report, and the unattended filer. Both are commands to the
 * review's actor, which files in its own `filing` state (`issueDirective` or `fileUnattended`); what follows a filing (the
 * epilogue) is its to run, once the filing is committed and its caller answered.
 */
export const registerReport = Effect.fnUntraced(function* registerReport() {
  const sessions = yield* Sessions;

  /** Reported, without the Liaison: abandoned for a new review, or past the deadline and its grace period. */
  const autoReport = Effect.fn("Directorate.autoReport")(function* autoReport(
    id: SealId,
    reason: string,
    abandonedBy?: SessionId
  ) {
    yield* sessions.autoReport(id, reason, abandonedBy);
  });

  const reportTool = (tool: DefineTool<Host>) => {
    // Reported: each gate pushes back once per new gap; locked budgets pass every gate.
    tool({
      description:
        "Issue the final Directorate Directive. Protocol gates push back once for each new gap (unread regions, missing Seats, subagents still running, containment drift, unverified entries); calling again proceeds and records the gap. Renders the directive from the dossier: only verified entries become findings. Output the returned markdown verbatim.",
      *execute(input, c, name) {
        const md = yield* sessions.report(
          yield* sealIdOf(input.seal, "door"),
          ToolCall.make({
            actor: actor(c),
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
