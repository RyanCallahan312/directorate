import { DateTime, Duration, Effect, Result, Schema } from "effect";

import { Liaison } from "#agents/agent.ts";
import type { Ledger } from "#ledger/entry.ts";
import type { SessionId } from "#platform/host-id.ts";
import { actorFromToolContext, optional, str } from "#platform/platform.ts";
import type { DefineTool, Host } from "#platform/platform.ts";
import { ReportReader, sealIdOf } from "#records/records.ts";
import {
  assess,
  directiveFiled,
  freshnessChecked,
  pushedBack,
} from "#report/directive.ts";
import type { Freshness } from "#report/directive.ts";
import { heldBeforeFreshness, heldDrift } from "#report/gates.ts";
import { filedDirectiveReply } from "#report/relay-marker.ts";
import { ReportSchema } from "#report/render.ts";
import { abandoned, AbandonRefused } from "#review/custody.ts";
import { budget } from "#review/window.ts";
import { Seal } from "#seal/record.ts";
import type { SealId } from "#seal/seal-id.ts";
import {
  changesSinceSeal,
  currentFingerprint,
  FreshnessUnchecked,
  ProtocolHold,
  ReviewDoor,
  ToolCall,
} from "#seal/seal.ts";
import type { Current, DoorReview, ProseSchema } from "#seal/seal.ts";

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
  fresh?: Freshness
) {
  const checked =
    fresh ??
    (yield* observeFilingFreshness(
      seal,
      yield* Effect.result(currentFingerprint(seal))
    ));

  const assessed = freshnessChecked(seal, checked);
  const { phase } = yield* budget(seal.window);

  const directive = assess(assessed, ledger, checked, phase).forFiling(
    opts.auto,
    opts.extraReasons ?? []
  );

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

type FilingReview<E> = Pick<DoorReview, "seal"> & {
  readonly ledger: Effect.Effect<Ledger, E>;
};

export const abandonReview = Effect.fn("Directorate.abandonReview")(
  function* abandonReview<E>(review: FilingReview<E>, abandonedBy: SessionId) {
    const { seal } = review;

    if (seal.ownerSession !== abandonedBy) {
      return yield* new AbandonRefused({ seal: seal.id });
    }

    const directive = yield* finalize(abandoned(seal), yield* review.ledger, {
      auto: true,
      extraReasons: ["abandoned for a new review"],
    });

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
          md: yield* (yield* ReportReader).readReport(seal.id),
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

    const held = heldBeforeFreshness(seal, ledger, phase);

    if (held) {
      return heldRevision(held);
    }

    const cur = yield* Effect.result(currentFingerprint(seal));

    const fresh = yield* observeFilingFreshness(seal, cur);

    const drift =
      Result.isSuccess(cur) && fresh.stale
        ? heldDrift(seal, {
            changed: fresh.stale,
            fingerprint: cur.success.fingerprint,
          })
        : undefined;

    if (drift) {
      return heldRevision(drift);
    }

    const reported = yield* finalize(
      seal,
      ledger,
      { approach: prose.approach, synthesis: prose.synthesis },
      fresh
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

  const abandon = (id: SealId, abandonedBy: SessionId) =>
    door.abandon(id, abandonedBy);

  const reportTool = <R>(
    tool: DefineTool<Host | R>,
    settleBeforeReport: (
      sealId: SealId,
      call: ToolCall
    ) => Effect.Effect<void, never, Host | R>
  ) => {
    tool({
      description:
        "Issue the final Directorate Directive. Protocol gates push back once for each new gap (unread regions, missing Seats, subagents still running, containment drift, unverified entries); calling again proceeds and records the gap. Renders the directive from the dossier: only verified entries become Verdict Findings, and entries the risk-budget gate routed past Compliance render as capped Advisory Notes that never set the verdict. Once filed, it returns the Directive and the marker line to end your answer with; the Directorate relays the Directive to your caller in its place.",
      *execute(input, c, name) {
        const sealId = yield* sealIdOf(input.seal, "door");

        const call = ToolCall.make({
          actor: actorFromToolContext(c),
          callers: "owner",
          lockdown: "exempt",
          reported: "shown",
          tool: name,
        });

        yield* settleBeforeReport(sealId, call);

        const md = yield* door.report(sealId, call, {
          approach: input.approach,
          synthesis: input.synthesis,
        });

        return { content: filedDirectiveReply(sealId, md) };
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

  return { abandon, reportTool };
});
