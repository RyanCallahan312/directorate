// Filing the Directive: directorate_report through its protocol gates, and automatic reporting for abandoned or expired
// reviews. Either way the report is rendered and saved once, and the seal is reported from then on.
import { SessionMessage } from "@opencode/schema/session-message";
import { Clock, DateTime, Effect, Result, Schema } from "effect";
import type { Digest } from "effect/crypto";

import { recover } from "../../platform/error.ts";
import type { SessionId } from "../../platform/host-id.ts";
import { actor, optional, sha256, str } from "../../platform/platform.ts";
import type { DefineTool, Host } from "../../platform/platform.ts";
import { Records, sealIdOf } from "../../records/records.ts";
import { Seal } from "../../seal/record.ts";
import type { SealId } from "../../seal/seal-id.ts";
import {
  BackgroundWrite,
  changesSinceSeal,
  currentFingerprint,
  FreshnessUnchecked,
  Sessions,
  ToolCall,
} from "../../seal/seal.ts";
import type { Current } from "../../seal/seal.ts";
import { abandoned, AbandonRefused } from "../../workflow/review/custody.ts";
import { budget, GRACE_MS } from "../../workflow/review/window.ts";
import { Liaison } from "../agents/agent.ts";
import type { Ledger } from "../ledger/entry.ts";
import {
  assess,
  Directive,
  directiveFiled,
  freshnessChecked,
  isComplete,
  pushedBack,
} from "./directive.ts";
import type { Freshness } from "./directive.ts";
import { heldAfterFreshness, heldBeforeFreshness } from "./gates.ts";
import { renderReport, ReportSchema } from "./render.ts";

/** A freshness check's outcome: the target's current ends, or why they could not be told. */
type CurrentCheck = Result.Result<
  Current,
  Effect.Error<ReturnType<typeof currentFingerprint>>
>;

/** How a Directive is filed: with the Liaison's prose, or unattended (`auto`) with the reasons it was filed without it. */
const FilingSchema = Schema.Struct({
  approach: ReportSchema.fields.approach,
  auto: Schema.optionalKey(Schema.Boolean),
  extraReasons: Schema.optionalKey(Schema.Array(Schema.String)),
  synthesis: ReportSchema.fields.synthesis,
});

/** What directorate_report answers: the report, and the seal it reported now (none if the seal was reported before). */
const ReportedSchema = Schema.Struct({
  md: Schema.String,
  seal: Schema.UndefinedOr(Seal),
});

/** A protocol gate pushes back: the Liaison reads why, and calling again proceeds. */
class ProtocolHold extends Schema.TaggedError<
  ProtocolHold,
  { readonly brand: unique symbol }
>()("ProtocolHold", { message: Schema.String }) {}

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

  const a = assess(assessed, ledger, { stale, unverified }, phase);

  const status = opts.auto && isComplete(a.status) ? "partial" : a.status;
  const reasons = [...a.reasons, ...(opts.extraReasons ?? [])];

  const md = renderReport({
    approach: opts.approach,
    ledger,
    reasons,
    seal: assessed,
    status,
    synthesis: opts.synthesis,
  });

  const reported = directiveFiled(
    assessed,
    Directive.make({ reasons, status }),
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
        DateTime.toEpochMillis(seal.deadline) + GRACE_MS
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
    prose: Pick<typeof FilingSchema.Type, "approach" | "synthesis">
  ) {
    const { seal } = review;

    // A reported seal shows its saved report to anyone allowed to ask.
    if (seal.reportedAt) {
      return {
        out: Result.succeed({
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
      out: Result.fail(new ProtocolHold({ message })),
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
      out: Result.succeed(reported),
      report: reported.md,
      seal: reported.seal,
    };
  }
);

/** Filed unattended, for `reason`: abandoned for a new review, or past the deadline and its grace period. */
export class UnattendedFiling extends Schema.TaggedClass<
  UnattendedFiling,
  { readonly brand: unique symbol }
>()("Unattended", { reason: Schema.String }) {}

/** Filed by the Liaison's directorate_report. */
export class LiaisonFiling extends Schema.TaggedClass<
  LiaisonFiling,
  { readonly brand: unique symbol }
>()("Liaison", {}) {}

/** What kind of filing reported a seal, which decides whom the epilogue tells. */
export const FilingKindSchema = Schema.Union([
  UnattendedFiling,
  LiaisonFiling,
]).pipe(Schema.toTaggedUnion("_tag"));

export type FilingKind = typeof FilingKindSchema.Type;

/**
 * The wires the epilogue reports through: `filed` hears of every seal reported here; `recovered` tells the caller of a
 * review the watchdog woke that the Liaison filed it.
 */
interface EpilogueWires {
  readonly filed: (sealId: SealId) => void;
  readonly recovered: (
    seal: Seal,
    md: string
  ) => Effect.Effect<void, never, Host | Digest.Digest>;
}

/** Each Sessions' seals whose epilogue has sent its notice: a second run for the same seal tells no one again. */
const noticesSent = new WeakMap<Sessions["Service"], Set<SealId>>();

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Which notice a filing sends: the owner's of an unattended filing, or the caller's of a recovered review. */
export const NoticeSchema = Schema.Literals(["unattended", "recovered"]);

/**
 * The host message id of `notice` for the filed `seal`, the same every time it is derived: an ascending id at the
 * filing's time, its random part a hash of the seal and the notice. The host admits a message id once, so a notice sent
 * again, by a reload that runs the epilogue again, is the one already queued or shown.
 */
export const noticeId = Effect.fnUntraced(function* noticeId(
  seal: Seal,
  notice: typeof NoticeSchema.Type
) {
  const at = BigInt(
    seal.reportedAt ? DateTime.toEpochMillis(seal.reportedAt) : 0
  );

  const time = (at * 0x10_00n + 1n).toString(16).padStart(12, "0").slice(-12);
  const digest = yield* sha256(`${seal.id}:${notice}`);

  const random = Array.from({ length: 14 }, (_, index) =>
    BASE62.charAt(
      Number.parseInt(digest.slice(index * 2, index * 2 + 2), 16) % 62
    )
  ).join("");

  return SessionMessage.ID.make(`msg_${time}${random}`);
});

/** Whether this is the first notice for `sealId` through `sessions`, which it then records. */
const firstNotice = (sessions: Sessions["Service"], sealId: SealId) =>
  Effect.sync(() => {
    const sent = noticesSent.get(sessions) ?? new Set<SealId>();
    noticesSent.set(sessions, sent);

    if (sent.has(sealId)) {
      return false;
    }

    sent.add(sealId);

    return true;
  });

/**
 * What follows a filing once the door has saved it, in order: `filed` hears of the seal, the review's sessions close
 * (running children stop, bindings and the seal marker go, memo entries are freed), and then the notice its kind calls
 * for: the owner hears of an unattended filing; the caller of a recovered review hears the Liaison filed it. Safe to run
 * twice for one seal: closing again changes nothing, and the notice is sent once per Sessions. Never fails: each step's
 * failure is logged and the next step still runs, and nothing here reopens the seal.
 */
export const epilogue = (wires: EpilogueWires) =>
  Effect.fn("Directorate.epilogue")(function* afterFiling(
    seal: Seal,
    md: string,
    filing: FilingKind
  ) {
    const sessions = yield* Sessions;

    yield* Effect.sync(() => wires.filed(seal.id)).pipe(
      recover(`hearing of the filing of ${seal.id}`)
    );
    yield* sessions
      .close(seal)
      .pipe(recover(`closing the sessions of the filed ${seal.id}`));

    const notice = FilingKindSchema.match(filing, {
      Liaison: () =>
        seal.recovery?.ownerSession === seal.ownerSession
          ? wires.recovered(seal, md)
          : undefined,
      Unattended: ({ reason }) =>
        noticeId(seal, "unattended").pipe(
          Effect.flatMap((id) =>
            sessions.notify(
              seal,
              `The Directorate <intervened/filed> the directive for ${seal.id} (${reason}):\n\n${md}`,
              id
            )
          )
        ),
    });

    if (notice && (yield* firstNotice(sessions, seal.id))) {
      yield* notice.pipe(recover(`telling of the filing of ${seal.id}`));
    }
  });

/**
 * Directive filing for this plugin instance: directorate_report, and the unattended filer. What follows a filing (the
 * epilogue) is the review's own actor's to run, once the filing is committed and its caller answered.
 */
export const registerReport = Effect.fnUntraced(function* registerReport() {
  const store = yield* Records;
  const sessions = yield* Sessions;

  /** Reported, without the Liaison: abandoned for a new review, or past the deadline and its grace period. */
  const autoReport = Effect.fn("Directorate.autoReport")(function* autoReport(
    id: SealId,
    reason: string,
    abandonedBy?: SessionId
  ) {
    yield* sessions.mutate(id, BackgroundWrite.make({}), (review) =>
      fileUnattended(review, reason, abandonedBy)
    );
  });

  const reportTool = (
    tool: DefineTool<Host | Effect.Services<ReturnType<typeof finalize>>>
  ) => {
    // Reported: each gate pushes back once per new gap; locked budgets pass every gate.
    tool({
      description:
        "Issue the final Directorate Directive. Protocol gates push back once for each new gap (unread regions, missing Seats, subagents still running, containment drift, unverified entries); calling again proceeds and records the gap. Renders the directive from the dossier: only verified entries become findings. Output the returned markdown verbatim.",
      *execute(input, c, name) {
        const filing = yield* sessions.mutate(
          yield* sealIdOf(input.seal, "door"),
          ToolCall.make({
            actor: actor(c),
            callers: "owner",
            lockdown: "exempt",
            reported: "shown",
            tool: name,
          }),
          (review) =>
            issueDirective(review, input).pipe(
              Effect.provideService(Records, store)
            )
        );

        const { md } = yield* Effect.fromResult<
          typeof ReportedSchema.Type,
          ProtocolHold
        >(filing);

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
