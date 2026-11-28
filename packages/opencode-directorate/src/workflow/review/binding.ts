// Binding: one short-lived actor per session that takes a review on (started fresh, re-checked, resumed or taken over)
// one change at a time. It opens or takes the new review first, then retires the one it replaces, records the session's
// marker, and hands a new seal to the ship loop. A replacement or takeover touches two reviews, so before the first
// write it leaves a pending-binding intent under the state root; a crash between the two records is repaired from it
// the next time the session's Binding comes up: an uncommitted new review is cleaned away (never captured again), and a
// committed one resumes the remaining steps.
import {
  createEffectActor,
  createEffectLogic,
  setupEffect,
} from "@xstate/effect";
import {
  Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Schema,
  Stream,
} from "effect";

import { Actor, Compliance, Seat } from "../../feature/agents/agent.ts";
import { seatName } from "../../feature/dispatch/lifecycle.ts";
import { ModelRef } from "../../feature/dispatch/seat.ts";
import { currentSeverity, unresolved } from "../../feature/ledger/decide.ts";
import type { EntryId } from "../../feature/ledger/entry.ts";
import type { registerReport } from "../../feature/report/report.ts";
import { resolve } from "../../feature/settings/file.ts";
import { SettingsStore } from "../../feature/settings/settings.ts";
import { ignore } from "../../platform/error.ts";
import { asSessionId, SessionIdSchema } from "../../platform/host-id.ts";
import type { SessionId } from "../../platform/host-id.ts";
import {
  bindingClaim,
  Claims,
  Host,
  locationKey,
  Mailroom,
  optional,
  ProcessIdentity,
  RequestIdSchema,
  str,
} from "../../platform/platform.ts";
import type { RequestId } from "../../platform/platform.ts";
import { Records, sealIdOf } from "../../records/records.ts";
import { coverageSummary } from "../../seal/coverage.ts";
import { Seal } from "../../seal/record.ts";
import { SealIdSchema } from "../../seal/seal-id.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { done, RepoScope, Sessions, Takeover } from "../../seal/seal.ts";
import { TargetKindSchema } from "../../seal/target.ts";
import { ReviewBureau } from "./bureau.ts";
import { AbandonRefused, resumedBy } from "./custody.ts";
import {
  recheckable,
  rechecking,
  ReviewConflict,
  sealId,
  sealing,
} from "./lifecycle.ts";
import {
  DEFAULT_REVIEW_SCOPE,
  ModeSchema,
  REVIEW_SCOPE_TARGET,
  ReviewScopeSchema,
} from "./request.ts";
import type { ReviewScope } from "./request.ts";
import { asShipId } from "./ship-link.ts";
import type { ShipId } from "./ship-link.ts";
import {
  budget,
  BudgetMinutesSchema,
  isNormal,
  restarted,
  Window,
} from "./window.ts";

/** Files a review without its Liaison: abandoned for a new one, or past its deadline. */
export type AutoReporter = Effect.Success<
  ReturnType<typeof registerReport>
>["autoReport"];

/** Hands a new seal to the ship loop, which may own it. */
export type Sealed = (
  seal: Seal,
  shipID?: ShipId,
  scope?: ReviewScope
) => Effect.Effect<void>;

/** directorate_seal's input. */
export const SealInputSchema = Schema.Struct({
  abandon: optional(
    Schema.Boolean.annotate({
      description:
        "Close this session's unreported review (its partial report is saved) and seal a new one.",
    })
  ),
  budget_minutes: optional(BudgetMinutesSchema),
  mode: optional(
    ModeSchema.annotate({
      description:
        "Omit to use the configured default (directorate.json), else default.",
    })
  ),
  panel: optional(
    Schema.Boolean.annotate({
      description:
        "Panel review: several models (Directorate Seats) each review the whole change independently. true when the user asks for a panel or several models, false when they ask for one model; omit to use the configured default.",
    })
  ),
  panel_models: optional(
    Schema.Array(ModelRef).annotate({
      description:
        "The panel's models, only when the user names them (implies panel).",
    })
  ),
  question: optional(
    str.annotate({
      description: "The user's focus, if any; shown in the report.",
    })
  ),
  recheck: optional(
    str.annotate({
      description:
        "Seal id of a reported review to re-check after fixes: seals its target as it is now, keeps what was read in unchanged regions, and carries its findings for re-decision. Takes no target, scope, mode, or panel.",
    })
  ),
  repo: optional(
    str.annotate({
      description: "Repository directory; defaults to the session's directory.",
    })
  ),
  resume: optional(
    str.annotate({
      description:
        "Seal id of an unreported review to take over instead of sealing a new one.",
    })
  ),
  scope: optional(ReviewScopeSchema),
  ship: optional(
    str.annotate({
      description:
        "Only for an initial /directorate-ship review: copy the ship ID from the calling session. Omit on other reviews and re-checks.",
    })
  ),
  target: optional(
    Schema.Struct({
      base: optional(str),
      commit: optional(str),
      head: optional(str),
      kind: TargetKindSchema,
      paths: optional(
        Schema.Array(RepoScope).annotate({
          description:
            "Literal file or directory restrictions, supported only by local and paths targets.",
        })
      ),
      pr: optional(str),
    })
  ),
});

type SealInput = typeof SealInputSchema.Type;

// ---------- what a start tells the Liaison ----------

/** A seal's pinned ends: its base, and its head commit or the snapshotted working tree. */
const endsLine = (seal: Seal) =>
  `base ${seal.baseSha.slice(0, 12)} · head ${seal.pinsCommit ? seal.headSha.slice(0, 12) : "working tree (snapshotted)"}`;

/** The lenses directorate.json disabled for a seal, if any. */
const lensesOffLine = (seal: Seal) =>
  seal.lensesOff
    ? `Lenses disabled by directorate.json: ${seal.lensesOff.join(", ")}. Do not assign them; entries under them are rejected.`
    : undefined;

/** What a new seal tells the Liaison: its ends, the changed files and their regions, and what to do next. */
const sealSummary = (seal: Seal) => {
  const changedFiles = seal.files.filter((f) => f.isChanged);
  const regionIds = Map.groupBy(seal.regions, (r) => r.file);

  const rows = changedFiles.slice(0, 300).map(
    (f) =>
      `| ${f.path}${f.oldPath ? ` (from ${f.oldPath})` : ""} | ${f.status} | +${f.added} −${f.removed} | ${
        regionIds
          .get(f.path)
          ?.map((r) => r.id)
          .join(" ") || "—"
      } | ${f.excluded ?? ""} |`
  );

  const unchanged = seal.files.length - changedFiles.length;

  return [
    `Containment sealed \`${seal.id}\`: ${seal.description}.`,
    `${endsLine(seal)} · ${seal.files.length} files · ${seal.regions.length} regions · budget ${seal.budgetMinutes} min.`,
    lensesOffLine(seal),
    seal.panel && seal.regions.length
      ? `Directorate Seats (${seal.panel.length}): ${seal.panel.map(seatName).join(", ")}. Convene ${seal.panel.length} ${Seat.id} subagents now, in one turn, without a model: The Directorate assigns each launch the next open seat's model.`
      : undefined,
    "",
    "| File | Status | Lines | Regions | Excluded |",
    "|---|---|---|---|---|",
    ...rows,
    changedFiles.length > rows.length
      ? `| … ${changedFiles.length - rows.length} more files | | | | |`
      : undefined,
    unchanged
      ? `\n${unchanged} unchanged files in scope (whole-file regions; directorate_ls lists them).`
      : undefined,
    "",
    seal.regions.length
      ? "Next: read every region with directorate_diff (call it with only the seal to get the next unread chunk)."
      : "Nothing to review in this target. Inform the requester, or seal a different target.",
  ]
    .filter((line) => line !== undefined)
    .join("\n");
};

/** What a re-check seal tells the Liaison: what changed, which carried findings to re-decide, and what was left open. */
const recheckSummary = (
  earlier: Seal,
  r: Effect.Success<
    Effect.Success<ReturnType<typeof rechecking>>["attempt"]
  >["out"]
) => {
  const cov = coverageSummary(r.seal);

  const carried = (ids: readonly EntryId[]) =>
    r.ledger.entries
      .filter((e) => ids.includes(e.id))
      .map(
        (e) =>
          `- ${e.id} (${currentSeverity(e)}, ${e.carried?.id} in the earlier review) ${e.title}`
      )
      .join("\n");

  return [
    `Containment sealed \`${r.seal.id}\`, a re-check of \`${earlier.id}\` (${r.seal.mode}): ${r.seal.description}.`,
    `${endsLine(r.seal)} · ${r.seal.regions.length} regions, ${cov.read} already read in the earlier review and unchanged · ${cov.unread.length} to read · budget ${r.seal.budgetMinutes} min.`,
    earlier.panel
      ? "The earlier review had a panel; a re-check runs without Directorate Seats."
      : undefined,
    lensesOffLine(r.seal),
    "",
    r.files.length
      ? `Changed since the earlier review: ${r.files.join(", ")}`
      : "Nothing changed since the earlier review: its findings stand unless a change elsewhere fixes one.",
    r.reopened.length
      ? `\nReopened for re-decision (route to ${Compliance.id}):\n${carried(r.reopened)}`
      : undefined,
    r.kept.length
      ? `\nStill confirmed (nothing they rest on changed; route one to ${Compliance.id} only if a change elsewhere may fix it):\n${carried(r.kept)}`
      : undefined,
    r.unanswered.length
      ? `\nUnanswered in the earlier review (answer them if the change touched them, else note them again):\n${r.unanswered.map((t) => `- ${t}`).join("\n")}`
      : undefined,
    "",
    `Next: read the unread regions with directorate_diff, look for new defects only in code changed since the earlier review, and route the reopened findings to ${Compliance.id}: confirmed (re-anchored) if still present, resolved with the fixing lines if fixed, refuted if it never held.`,
  ]
    .filter((line) => line !== undefined)
    .join("\n");
};

// ---------- the pending-binding intent ----------

/**
 * Which change an intent covers: a new review replacing the session's review, a review taken over, or a committed
 * review whose session marker could not be written (`repair`: only the marker is left to do).
 */
const IntentKindSchema = Schema.Literals(["replace", "takeover", "repair"]);

const isTakeover = Schema.is(IntentKindSchema.pick(["takeover"]));

/** How a committed review is handed to the ship loop: not at all, as a re-check, or as a ship's kickoff review. */
const LinkSchema = Schema.Literals(["none", "recheck", "ship"]);

const linksRecheck = Schema.is(LinkSchema.pick(["recheck"]));

const linksShip = Schema.is(LinkSchema.pick(["ship"]));

/**
 * A change in flight that touches two reviews: the session, the review it replaces (and that review's owner then), the
 * review it brings in, how that one is handed to the ship loop, and the Location whose activation wrote it (its
 * `locationKey`; intents written before it was recorded have none). Written before the first record changes, removed
 * once the session's marker and the ship link are settled; a marker that could not be written keeps it (or leaves a
 * `repair` intent) for the session's next Binding to write again.
 */
export class BindingIntent extends Schema.Class<
  BindingIntent,
  { readonly brand: unique symbol }
>("directorate/BindingIntent")({
  kind: IntentKindSchema,
  link: LinkSchema,
  location: Schema.optional(Schema.String),
  priorOwner: Schema.optional(SessionIdSchema),
  priorSeal: Schema.optional(SealIdSchema),
  proposed: SealIdSchema,
  scope: Schema.optional(ReviewScopeSchema),
  session: SessionIdSchema,
  ship: Schema.optional(Schema.String),
  version: Schema.Literal(1),
}) {}

const IntentJson = Schema.fromJsonString(BindingIntent);

const decodeIntent = Schema.decodeUnknownOption(IntentJson);

const encodeIntent = Schema.encodeSync(IntentJson);

/** Where the session's pending-binding intents live: `<StateRoot>/.bindings/`, private to the user. */
const intents = Effect.gen(function* intents() {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const { root } = yield* Records;
  const dir = paths.join(root, ".bindings");

  const fileOf = (session: SessionId) =>
    paths.join(dir, `${encodeURIComponent(session)}.json`);

  return {
    /** The sessions an intent is left for, as their intent files name them; an unreadable directory has none. */
    all: fs.readDirectory(dir).pipe(
      Effect.map((names) =>
        names.flatMap((name) =>
          name.endsWith(".json")
            ? Option.toArray(
                asSessionId(decodeURIComponent(name.slice(0, -".json".length)))
              )
            : []
        )
      ),
      Effect.orElseSucceed(() => [])
    ),
    /** Removes the session's intent, if any. */
    clear: (session: SessionId) =>
      fs
        .remove(fileOf(session), { force: true })
        .pipe(ignore(`could not remove the binding intent of ${session}`)),
    /** The session's intent, if one is left; an unreadable one reads as none. */
    load: (session: SessionId) =>
      fs.readFileString(fileOf(session)).pipe(
        Effect.map(decodeIntent),
        Effect.orElseSucceed(() => Option.none<BindingIntent>())
      ),
    /** Writes the session's intent whole: to a private temporary sibling first, renamed over the intent once written. */
    save: (intent: BindingIntent) =>
      Effect.gen(function* save() {
        yield* fs.makeDirectory(dir, { mode: 0o700, recursive: true });

        const tmp = yield* fs.makeTempFileScoped({
          directory: dir,
          prefix: ".intent-",
        });

        yield* fs.writeFileString(tmp, encodeIntent(intent), { mode: 0o600 });
        yield* fs.rename(tmp, fileOf(intent.session));
      }).pipe(Effect.scoped),
  };
});

// ---------- the desk ----------

/** A START its caller cancelled before the change committed: nothing was written, and no one is answered. */
export class StartCancelled extends Schema.TaggedError<
  StartCancelled,
  { readonly brand: unique symbol }
>()("StartCancelled", { message: Schema.String }) {}

/**
 * A Binding's desk: the answer to a START, the filer that retires a replaced review, the ship loop's handle, telling
 * another session's Binding to clear that session's marker (without waiting for it), and each served START's
 * cancellation latch (by request id, from its first step until its change ends).
 */
const deskOf = (
  answer: (
    requestId: RequestId | undefined,
    exit: Exit.Exit<string, Error>
  ) => Effect.Effect<void>,
  autoReport: AutoReporter,
  sealed: Sealed,
  clearMarker: (session: SessionId, seal: SealId) => Effect.Effect<void>
) => {
  const latches = new Map<RequestId, Deferred.Deferred<true>>();

  /** The START's latch, made on first use. */
  const latch = (requestId: RequestId) => {
    const found = latches.get(requestId);

    if (found) {
      return found;
    }

    const made = Deferred.makeUnsafe<true>();
    latches.set(requestId, made);

    return made;
  };

  return {
    answer,
    autoReport,
    /** Fails with StartCancelled if the START's caller cancelled it; a repair (no request) is never cancelled. */
    checkCancelled: (requestId: RequestId | undefined) =>
      requestId === undefined
        ? Effect.void
        : Deferred.isDone(latch(requestId)).pipe(
            Effect.flatMap((cancelled) =>
              cancelled
                ? Effect.fail(
                    new StartCancelled({
                      message:
                        "The review was not started: its caller cancelled it before it committed.",
                    })
                  )
                : Effect.void
            )
          ),
    clearMarker,
    latch,
    /** The START's change ended: its latch goes. */
    release: (requestId: RequestId) =>
      Effect.sync(() => {
        latches.delete(requestId);
      }),
    sealed,
    /** The START's caller cancelled it: steps that have not committed stop. */
    trip: (requestId: RequestId) =>
      Deferred.succeed(latch(requestId), true).pipe(Effect.asVoid),
  };
};

/**
 * What a Binding's effects reach outside its context: the unattended filer that retires a replaced review, the ship
 * loop's handle for a new seal, the answer to a START, and its cancellation latch.
 */
export class BindingDesk extends Context.Service<
  BindingDesk,
  ReturnType<typeof deskOf>
>()("directorate/BindingDesk") {}

// ---------- the steps ----------

/** A START: who asks, and the directorate_seal request. */
const StartSchema = Schema.Struct({ actor: Actor, request: SealInputSchema });

/**
 * What validating a start found: the reported review to re-check, the review it replaces, the review to resume, and the
 * reserved id of a new one.
 */
const PlanSchema = Schema.Struct({
  earlier: Schema.optional(Seal),
  prior: Schema.optional(Seal),
  proposed: Schema.optional(SealIdSchema),
  resume: Schema.optional(SealIdSchema),
});

/** A review opened or taken: its seal, what to tell the Liaison, and the owner a takeover took it from. */
const OpenedSchema = Schema.Struct({
  previousOwner: Schema.optional(SessionIdSchema),
  seal: Seal,
  takeover: Schema.Boolean,
  text: Schema.String,
});

const StepInputSchema = Schema.Struct({
  plan: PlanSchema,
  requestId: Schema.UndefinedOr(RequestIdSchema),
  session: SessionIdSchema,
  start: Schema.UndefinedOr(StartSchema),
});

const OpenedInputSchema = Schema.Struct({
  ...StepInputSchema.fields,
  opened: Schema.UndefinedOr(OpenedSchema),
});

/** A failed step answers its START with the failure; a repair has no caller. */
const answering = <A, E extends Error, R>(
  requestId: RequestId | undefined,
  step: Effect.Effect<A, E, R>
) =>
  step.pipe(
    Effect.tapError((failure) =>
      BindingDesk.use((desk) => desk.answer(requestId, Exit.fail(failure)))
    )
  );

/** How a new review is handed to the ship loop: every re-check, and a ship's own kickoff review. */
const linkOf = (recheck: boolean, shipID: ShipId | undefined) => {
  if (recheck) {
    return LinkSchema.make("recheck");
  }

  return LinkSchema.make(shipID ? "ship" : "none");
};

/** The steps' own start: one recovered from an intent has none, and its steps read the intent instead. */
const startOf = (start: typeof StartSchema.Type | undefined) =>
  Option.fromNullishOr(start);

/** `validate`: checks the request against the session's review and the one it names; nothing is written. */
const validateLogic = createEffectLogic({
  effect: ({ input }) =>
    answering(
      input.requestId,
      Effect.gen(function* validate() {
        const store = yield* Records;
        const sessions = yield* Sessions;
        const start = startOf(input.start);

        if (Option.isNone(start)) {
          return input.plan;
        }

        const { actor, request } = start.value;

        // Checked before abandoning, so a bad re-check target never files the active review.
        const earlier = request.recheck
          ? yield* store.load(yield* sealIdOf(request.recheck, "lookup"))
          : undefined;

        if (earlier) {
          yield* recheckable(earlier);
        }

        const prior = yield* sessions.active(actor.session);

        const replaced =
          prior && prior.id !== request.resume ? prior : undefined;

        if (replaced) {
          if (!request.abandon) {
            return yield* new ReviewConflict({
              message: `This session already holds an active containment seal ${replaced.id}. Close it with directorate_report, or pass abandon: true to file its partial directive and start over.`,
            });
          }

          if (replaced.ownerSession !== actor.session) {
            return yield* new AbandonRefused({ seal: replaced.id });
          }
        }

        yield* (yield* BindingDesk).checkCancelled(input.requestId);

        return PlanSchema.make({
          earlier,
          prior: replaced,
          resume:
            !earlier && request.resume
              ? yield* sealIdOf(request.resume, "door")
              : undefined,
        });
      })
    ),
  schemas: { input: StepInputSchema },
});

/**
 * `reserve`: a new review's id, and for a change that touches two reviews (a replacement or a takeover), the
 * pending-binding intent, written before either record changes.
 */
const reserveLogic = createEffectLogic({
  effect: ({ input }) =>
    answering(
      input.requestId,
      Effect.gen(function* reserve() {
        const start = startOf(input.start);

        if (Option.isNone(start)) {
          return input.plan;
        }

        const { request } = start.value;
        const { plan } = input;
        const desk = yield* BindingDesk;
        yield* desk.checkCancelled(input.requestId);

        const proposed = plan.resume ?? (yield* sealId(yield* DateTime.now));

        const shipID = Option.getOrUndefined(asShipId(request.ship));

        if (plan.prior || plan.resume) {
          yield* (yield* intents).save(
            BindingIntent.make({
              kind: plan.resume ? "takeover" : "replace",
              link: linkOf(plan.earlier !== undefined, shipID),
              location: locationKey((yield* Host).location),
              priorOwner: plan.prior?.ownerSession,
              priorSeal: plan.prior?.id,
              proposed,
              scope: request.scope,
              session: input.session,
              ship: shipID,
              version: 1,
            })
          );

          // Cancelled while the intent was written: it goes, and nothing else was.
          yield* desk
            .checkCancelled(input.requestId)
            .pipe(
              Effect.tapError(() =>
                intents.pipe(
                  Effect.flatMap((pending) => pending.clear(input.session))
                )
              )
            );
        }

        return PlanSchema.make({ ...plan, proposed });
      })
    ),
  schemas: { input: StepInputSchema },
});

/** The steps of `openOrTake` up to and including the new review's commit (see `openLogic`). */
const opening = Effect.fnUntraced(function* opening(
  input: typeof StepInputSchema.Type
) {
  const host = yield* Host;
  const bureau = yield* ReviewBureau;
  const sessions = yield* Sessions;
  const store = yield* Records;
  const settings = yield* SettingsStore;
  const { pid } = yield* ProcessIdentity;
  const { plan } = input;
  const start = startOf(input.start);

  if (Option.isNone(start)) {
    return yield* new ReviewConflict({
      message: "A recovered binding has nothing to open.",
    });
  }

  const { actor: a, request } = start.value;
  const desk = yield* BindingDesk;
  yield* desk.checkCancelled(input.requestId);

  // A capture its caller cancels stops before its commit, never inside it: once committed, the change goes on.
  const latch =
    input.requestId === undefined ? undefined : desk.latch(input.requestId);

  if (plan.earlier) {
    const recheck = yield* rechecking({
      budgetMinutes: request.budget_minutes,
      id: plan.proposed,
      ledger: yield* store.loadLedger(plan.earlier.id),
      owner: a,
      prior: plan.earlier,
      question: request.question,
    });

    const r = yield* bureau.capture(recheck.id, recheck.attempt, latch);

    return OpenedSchema.make({
      seal: r.seal,
      takeover: false,
      text: recheckSummary(plan.earlier, r),
    });
  }

  if (plan.resume) {
    const { seal, previousOwner } = yield* sessions.mutate(
      plan.resume,
      Takeover.make({}),
      (review) =>
        Effect.gen(function* openContainment() {
          const s = review.seal;

          if (s.reportedAt) {
            return yield* new ReviewConflict({
              message: `${s.id} was already reported; directorate_report with this seal shows the saved directive. To re-check it after fixes, pass recheck: "${s.id}" instead.`,
            });
          }

          // A spent budget gets more time (Window.takeover), unless the caller names a budget.
          const now = yield* DateTime.now;
          const { window } = s;
          const { phase } = yield* budget(window);

          const takeover =
            s.ownerSession === a.session || isNormal(phase)
              ? undefined
              : window.takeover(now);

          const restart =
            request.budget_minutes === undefined
              ? takeover
              : Window.open(now, request.budget_minutes);

          const resumed = resumedBy(s, a, pid, now);

          const updated =
            restart === undefined ? resumed : restarted(resumed, restart);

          return {
            out: { previousOwner: s.ownerSession, seal: updated },
            seal: updated,
          };
        })
    );

    const cov = coverageSummary(seal);

    return OpenedSchema.make({
      previousOwner,
      seal,
      takeover: true,
      text: `Resumed containment \`${seal.id}\` (${seal.mode}): ${seal.description}. Observed ${cov.read}/${cov.total}; ${unresolved(yield* store.loadLedger(seal.id)).length} entries unresolved. Continue where it stopped: directorate_diff for unread regions, directorate_ledger_list for entries.`,
    });
  }

  const repo =
    request.repo ||
    (yield* sessions.directory(a.session)) ||
    host.location.directory;

  yield* store.gc().pipe(ignore("old seal cleanup failed", "Warn"));
  yield* desk.checkCancelled(input.requestId);
  const configured = (yield* settings.load(repo)).effective;

  const { mode, panel, budgetMinutes, lensesOff } = resolve(configured, {
    budgetMinutes: request.budget_minutes,
    mode: request.mode,
    panel: request.panel,
    panelModels: request.panel_models,
  });

  const fresh = yield* sealing({
    budgetMinutes,
    id: plan.proposed,
    lensesOff,
    mode,
    owner: a,
    panel,
    question: request.question,
    repo,
    target: request.target ?? {
      kind: REVIEW_SCOPE_TARGET[
        request.scope ?? configured.default_scope ?? DEFAULT_REVIEW_SCOPE
      ],
    },
  });

  const seal = yield* bureau.capture(fresh.id, fresh.attempt, latch);

  return OpenedSchema.make({
    seal,
    takeover: false,
    text: sealSummary(seal),
  });
});

/**
 * Whether a failed `openOrTake` committed all the same: a failure may come after the new review or the takeover
 * committed (reading its summary), or leave the commit uncertain (its writer stopped, or its command timed out, after
 * admitting it). The store decides: the new review exists, or the review taken over records this session as its owner
 * since the step began. A committed change goes on, with a shorter summary; otherwise the failure stands.
 */
const committedAnyway = Effect.fnUntraced(function* committedAnyway<E>(
  input: typeof StepInputSchema.Type,
  began: DateTime.Utc,
  failure: E
) {
  const store = yield* Records;
  const { proposed, resume } = input.plan;
  const id = resume ?? proposed;
  const seal = id ? yield* store.find(id) : undefined;

  const took =
    seal !== undefined &&
    seal.ownerSession === input.session &&
    (resume === undefined ||
      (seal.resumedAt !== undefined &&
        DateTime.toEpochMillis(seal.resumedAt) >=
          DateTime.toEpochMillis(began)));

  if (!took) {
    return yield* Effect.fail(failure);
  }

  return OpenedSchema.make({
    previousOwner: resume ? seal.previousOwnerSessions?.at(-1) : undefined,
    seal,
    takeover: resume !== undefined,
    text: `${resume ? "Resumed" : "Sealed"} containment \`${seal.id}\` (${seal.mode}): ${seal.description}. Read its state with directorate_ledger_list and directorate_diff before going on.`,
  });
});

/**
 * `openOrTake`: the new review is sealed (fresh or a re-check), captured and committed by its own Review actor, or the
 * named one taken over through its door. A failure that left nothing committed removes the intent; a change that
 * committed goes on to retire the prior review, whatever failed after.
 */
const openLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* open() {
      const began = yield* DateTime.now;

      return yield* opening(input).pipe(
        Effect.catch((error) => committedAnyway(input, began, error))
      );
    }).pipe(
      // Nothing was committed: the intent goes, and the session's review is left as it was.
      Effect.tapError(() =>
        intents.pipe(Effect.flatMap((store) => store.clear(input.session)))
      ),
      (step) => answering(input.requestId, step)
    ),
  schemas: { input: StepInputSchema },
});

/**
 * `retirePrior`: the review the new one replaces is filed as abandoned by its owner (strictly after the new review
 * committed). One already reported, or no longer this session's, is left alone.
 */
const retireLogic = createEffectLogic({
  effect: ({ input }) =>
    answering(
      input.requestId,
      Effect.gen(function* retire() {
        const desk = yield* BindingDesk;
        const store = yield* Records;
        const { prior } = input.plan;

        if (!prior) {
          return;
        }

        const current = yield* store.find(prior.id);

        if (
          !current ||
          current.reportedAt ||
          current.ownerSession !== input.session
        ) {
          return;
        }

        yield* desk.autoReport(
          prior.id,
          "abandoned for a new review",
          input.session
        );
      })
    ),
  schemas: { input: OpenedInputSchema },
});

/** How long one write of a session's marker may take: `clearing` runs uninterruptibly. */
const MARKER_TIMEOUT = "10 seconds";

/**
 * `mark`: the session is bound to the review, and its `directorate-seal` marker records it. A takeover moves the
 * binding from the previous owner and tells the previous owner's Binding, which writes that session's marker, to clear
 * it if it still names the review. This Binding is the only writer of its own session's marker. Whether the marker was
 * written: a failed write never unpublishes the committed seal, and `finish` keeps the repair intent for it.
 */
const markLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* mark() {
      const bureau = yield* ReviewBureau;
      const claims = yield* Claims;
      const desk = yield* BindingDesk;
      const sessions = yield* Sessions;
      const { opened, session } = input;

      if (!opened) {
        return true;
      }

      const { previousOwner, seal } = opened;

      if (opened.takeover) {
        yield* bureau.markers.moveBinding(seal, previousOwner);

        if (previousOwner && previousOwner !== session) {
          yield* claims.dropSealHint(previousOwner, seal.id);
          yield* desk.clearMarker(previousOwner, seal.id);
        }
      } else {
        yield* sessions.bind(session, seal.id);
      }

      // The process-wide hint first, then the durable marker: every activation routes the session to the review.
      yield* claims.hintSeal(session, seal.id);

      return yield* bureau.markers.put(session, seal).pipe(
        Effect.timeoutOption(MARKER_TIMEOUT),
        Effect.map(Option.isSome),
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `[directorate] could not set the seal marker of ${session}; the session's next Binding sets it again`,
            cause
          ).pipe(Effect.as(false))
        )
      );
    }),
  schemas: { input: OpenedInputSchema },
});

/**
 * `clearing`: the session's marker is removed for each seal asked, if it still names that seal, in the order asked. It
 * runs uninterruptibly (each host call bounded), so a Binding handed over finishes it before the next one starts. The
 * seals it handled.
 */
const clearLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* clear() {
      const bureau = yield* ReviewBureau;
      const claims = yield* Claims;

      yield* Effect.forEach(
        input.clears,
        (seal) =>
          claims
            .dropSealHint(input.session, seal)
            .pipe(
              Effect.andThen(
                bureau.markers
                  .removeIf(input.session, seal)
                  .pipe(Effect.timeoutOption(MARKER_TIMEOUT))
              )
            ),
        { discard: true }
      );

      return input.clears.length;
    }).pipe(Effect.uninterruptible),
  schemas: {
    input: Schema.Struct({
      clears: Schema.Array(SealIdSchema),
      session: SessionIdSchema,
    }),
  },
});

/** `link`: a new seal goes to the ship loop: every re-check, and a ship's own kickoff review. */
const linkLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* link() {
      const desk = yield* BindingDesk;
      const { opened } = input;
      const start = startOf(input.start);

      if (!opened) {
        return;
      }

      if (Option.isNone(start)) {
        const intent = Option.getOrUndefined(
          yield* (yield* intents).load(input.session)
        );

        if (intent && linksRecheck(intent.link)) {
          yield* desk.sealed(opened.seal);
        }

        if (intent && linksShip(intent.link)) {
          yield* desk.sealed(
            opened.seal,
            Option.getOrUndefined(asShipId(intent.ship)),
            intent.scope
          );
        }

        return;
      }

      const { request } = start.value;

      if (input.plan.earlier) {
        yield* desk.sealed(opened.seal);

        return;
      }

      // A ship id that is not one names no ship, so the new seal is no ship's.
      const shipID = Option.getOrUndefined(asShipId(request.ship));

      if (!opened.takeover && shipID) {
        yield* desk.sealed(opened.seal, shipID, request.scope);
      }
    }),
  schemas: { input: OpenedInputSchema },
});

/**
 * `finish`: the intent goes, and the START hears the committed review's summary. A marker `mark` could not write keeps
 * the intent instead (a change that had none leaves a `repair` intent), its ship link marked done: the session's next
 * Binding writes the marker again.
 */
const finishLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* finish() {
      const desk = yield* BindingDesk;
      const pending = yield* intents;
      const { opened } = input;

      if (input.marked || !opened) {
        yield* pending.clear(input.session);
      } else {
        const kept = Option.getOrUndefined(yield* pending.load(input.session));

        yield* pending
          .save(
            BindingIntent.make({
              ...kept,
              kind: kept?.kind ?? "repair",
              link: "none",
              location: kept?.location ?? locationKey((yield* Host).location),
              proposed: opened.seal.id,
              session: input.session,
              version: 1,
            })
          )
          .pipe(
            ignore(
              `could not keep the marker repair of ${input.session}`,
              "Warn"
            )
          );
      }

      if (input.opened) {
        const { content } = yield* done(input.opened.seal, input.opened.text);
        yield* desk.answer(input.requestId, Exit.succeed(content));
      }
    }),
  schemas: {
    input: Schema.Struct({
      ...OpenedInputSchema.fields,
      marked: Schema.Boolean,
    }),
  },
});

/**
 * What recovering found: nothing to repair, a committed change to finish, or custody that moved on meanwhile; and, with
 * nothing pending, a marker that still names a reported review (`stale`), which the Binding clears.
 */
const RecoveredSchema = Schema.Struct({
  conflict: Schema.Boolean,
  opened: Schema.UndefinedOr(OpenedSchema),
  plan: PlanSchema,
  stale: Schema.UndefinedOr(SealIdSchema),
});

/**
 * With no change pending, the session's hint is rebuilt from its current marker and the review it names, reading only
 * (nothing is claimed, and every host read is bounded): an open review the session owns is hinted, a hint that names a
 * reported review goes, and a marker that still names a reported review is the stale one the Binding clears (a clear a
 * close cut off, say).
 */
const rehint = Effect.fnUntraced(function* rehint(session: SessionId) {
  const claims = yield* Claims;
  const sessions = yield* Sessions;
  const store = yield* Records;

  const marked = yield* sessions
    .recordedSeal(session)
    .pipe(
      Effect.timeoutOption(MARKER_TIMEOUT),
      Effect.map(Option.flatMap(Option.fromNullishOr))
    );

  /** The stored seal `id`, if it can be read. */
  const found = (id: SealId) =>
    store
      .find(id)
      .pipe(
        Effect.map(Option.fromNullishOr),
        Effect.orElseSucceed(Option.none)
      );

  const named = Option.isSome(marked)
    ? yield* found(marked.value)
    : Option.none();

  const hinted = Option.fromNullishOr(yield* claims.sealHint(session));

  const reported = Option.isSome(hinted)
    ? yield* found(hinted.value)
    : Option.none();

  if (
    Option.isSome(hinted) &&
    Option.exists(reported, (seal) => seal.reportedAt !== undefined)
  ) {
    yield* claims.dropSealHint(session, hinted.value);
  }

  const stale = named.pipe(
    Option.filter((seal) => seal.reportedAt !== undefined)
  );

  if (Option.isSome(stale)) {
    return Option.some(stale.value.id);
  }

  for (const seal of Option.toArray(named)) {
    if (seal.ownerSession === session) {
      yield* claims.hintSeal(session, seal.id);
    }
  }

  return Option.none<SealId>();
});

/**
 * `recovering`: a pending-binding intent a crash left. An uncommitted new review is cleaned away and never captured
 * again; a committed one resumes at `retirePrior`, which skips what is already done. A taken-over review the session no
 * longer owns, or a replaced review whose owner changed, is a conflict: the intent stays for a person to look at.
 */
const recoverLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* recover() {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const store = yield* Records;
      const pending = yield* intents;
      const intent = Option.getOrUndefined(yield* pending.load(input.session));

      const nothing = RecoveredSchema.make({
        conflict: false,
        opened: undefined,
        plan: PlanSchema.make({}),
        stale: undefined,
      });

      if (!intent) {
        const stale = yield* rehint(input.session).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `[directorate] could not rebuild the session hint of ${input.session}`,
              cause
            ).pipe(Effect.as(Option.none<SealId>()))
          )
        );

        return RecoveredSchema.make({
          ...nothing,
          stale: Option.getOrUndefined(stale),
        });
      }

      const proposed = yield* store.find(intent.proposed);

      const prior = intent.priorSeal
        ? yield* store.find(intent.priorSeal)
        : undefined;

      const plan = PlanSchema.make({ prior, proposed: intent.proposed });

      if (isTakeover(intent.kind)) {
        if (!proposed || proposed.ownerSession !== input.session) {
          yield* pending.clear(input.session);

          return nothing;
        }
      } else if (!proposed) {
        // Never committed: whatever a stopped capture left is removed; it is not captured again.
        const dir = paths.join(store.root, intent.proposed);

        if (!(yield* fs.exists(paths.join(dir, "commit.json")))) {
          yield* fs
            .remove(dir, { force: true, recursive: true })
            .pipe(ignore(`could not remove the abandoned capture ${dir}`));
        }

        yield* pending.clear(input.session);

        return nothing;
      }

      if (!proposed) {
        return nothing;
      }

      const conflict =
        prior !== undefined &&
        !prior.reportedAt &&
        prior.ownerSession !== intent.priorOwner;

      return RecoveredSchema.make({
        conflict,
        opened: OpenedSchema.make({
          seal: proposed,
          takeover: isTakeover(intent.kind),
          text: "",
        }),
        plan,
        stale: undefined,
      });
    }),
  schemas: { input: Schema.Struct({ session: SessionIdSchema }) },
});

// ---------- the machine ----------

/**
 * A Binding: the START it serves and what its change found and opened, whether `mark` wrote the session's marker, the
 * marker clears asked of it and not yet done (in the order asked), and whether it is handing the session over once
 * they are.
 */
const BindingContextSchema = Schema.Struct({
  accepted: Schema.UndefinedOr(RequestIdSchema),
  clears: Schema.Array(SealIdSchema),
  marked: Schema.Boolean,
  opened: Schema.UndefinedOr(OpenedSchema),
  plan: PlanSchema,
  serving: Schema.UndefinedOr(RequestIdSchema),
  session: SessionIdSchema,
  start: Schema.UndefinedOr(StartSchema),
  yielding: Schema.Boolean,
});

type BindingContext = typeof BindingContextSchema.Type;

/** How long an idle Binding stays up before it is released. */
const IDLE_MS = 30_000;

const stepInput = (context: BindingContext) => ({
  plan: context.plan,
  requestId: context.serving,
  session: context.session,
  start: context.start,
});

const openedInput = (context: BindingContext) => ({
  ...stepInput(context),
  opened: context.opened,
});

const finishInput = (context: BindingContext) => ({
  ...openedInput(context),
  marked: context.marked,
});

/** Back to idle, the change done or refused: nothing of it stays in context. */
const settled = (context: BindingContext): BindingContext => ({
  ...context,
  marked: true,
  opened: undefined,
  plan: PlanSchema.make({}),
  serving: undefined,
  start: undefined,
});

const RequestSchema = Schema.Struct({ requestId: RequestIdSchema });

export const bindingMachine = setupEffect({
  actions: {
    release: ({ requestId }) =>
      BindingDesk.use((desk) => desk.release(requestId)),
    trip: ({ requestId }) => BindingDesk.use((desk) => desk.trip(requestId)),
  },
  actors: {
    clear: clearLogic,
    finish: finishLogic,
    link: linkLogic,
    mark: markLogic,
    open: openLogic,
    recover: recoverLogic,
    reserve: reserveLogic,
    retire: retireLogic,
    validate: validateLogic,
  },
  delays: { idle: IDLE_MS },
  schemas: {
    actions: {
      release: { params: RequestSchema },
      trip: { params: RequestSchema },
    },
    context: BindingContextSchema,
    events: {
      CLEAR_MARKER_IF: Schema.Struct({ sealId: SealIdSchema }),
      START: Schema.Struct({
        ...StartSchema.fields,
        requestId: RequestIdSchema,
      }),
      YIELD: Schema.Struct({}),
      cancel: RequestSchema,
    },
    input: Schema.Struct({ session: SessionIdSchema }),
  },
}).createMachine({
  context: ({ input }) => ({
    accepted: undefined,
    clears: [],
    marked: true,
    opened: undefined,
    plan: PlanSchema.make({}),
    serving: undefined,
    session: input.session,
    start: undefined,
    yielding: false,
  }),
  id: "binding",
  initial: "recovering",
  // A cancel of the START being served trips its latch: a step that has not committed stops (a capture before its
  // commit, never inside it), and once the new review is committed the change finishes. Any other cancel is stale.
  // A marker clear may come at any time (a review's epilogue, another session's takeover): it waits in context until
  // the Binding is idle, then `clearing` does it. A handover (YIELD) finishes the clears waiting before the actor ends.
  on: {
    CLEAR_MARKER_IF: ({ context, event }) => ({
      context: { ...context, clears: [...context.clears, event.sealId] },
    }),
    YIELD: ({ context }) => ({
      context: { ...context, yielding: true },
      target: context.clears.length ? ".clearing" : ".released",
    }),
    cancel: ({ actions, context, event, self }, enq) => {
      if (context.serving === event.requestId) {
        enq(actions.trip, { requestId: event.requestId, self });
      }
    },
  },
  states: {
    changing: {
      initial: "validate",
      states: {
        finish: {
          invoke: {
            input: ({ context }) => finishInput(context),
            onDone: ({ actions, context, self }, enq) => {
              if (context.serving) {
                enq(actions.release, { requestId: context.serving, self });
              }

              return { context: settled(context), target: "#binding.idle" };
            },
            onError: ({ actions, context, self }, enq) => {
              if (context.serving) {
                enq(actions.release, { requestId: context.serving, self });
              }

              return { context: settled(context), target: "#binding.idle" };
            },
            src: "finish",
          },
        },
        link: {
          invoke: {
            input: ({ context }) => openedInput(context),
            onDone: { target: "finish" },
            onError: { target: "finish" },
            src: "link",
          },
        },
        // A marker that could not be written leaves the committed review as it is: `finish` keeps the repair intent.
        mark: {
          invoke: {
            input: ({ context }) => openedInput(context),
            onDone: ({ context, event }) => ({
              context: { ...context, marked: event.output },
              target: "link",
            }),
            onError: ({ context }) => ({
              context: { ...context, marked: false },
              target: "link",
            }),
            src: "mark",
          },
        },
        openOrTake: {
          invoke: {
            input: ({ context }) => stepInput(context),
            onDone: ({ context, event }) => ({
              context: { ...context, opened: event.output },
              target: "retirePrior",
            }),
            onError: ({ actions, context, self }, enq) => {
              if (context.serving) {
                enq(actions.release, { requestId: context.serving, self });
              }

              return { context: settled(context), target: "#binding.idle" };
            },
            src: "open",
          },
        },
        reserve: {
          invoke: {
            input: ({ context }) => stepInput(context),
            onDone: ({ context, event }) => ({
              context: { ...context, plan: event.output },
              target: "openOrTake",
            }),
            onError: ({ actions, context, self }, enq) => {
              if (context.serving) {
                enq(actions.release, { requestId: context.serving, self });
              }

              return { context: settled(context), target: "#binding.idle" };
            },
            src: "reserve",
          },
        },
        // A failure here leaves the intent: the next time the session's Binding comes up, it finishes the change.
        retirePrior: {
          invoke: {
            input: ({ context }) => openedInput(context),
            onDone: { target: "mark" },
            onError: ({ actions, context, self }, enq) => {
              if (context.serving) {
                enq(actions.release, { requestId: context.serving, self });
              }

              return { context: settled(context), target: "#binding.idle" };
            },
            src: "retire",
          },
        },
        validate: {
          invoke: {
            input: ({ context }) => stepInput(context),
            onDone: ({ context, event }) => ({
              context: { ...context, plan: event.output },
              target: "reserve",
            }),
            onError: ({ actions, context, self }, enq) => {
              if (context.serving) {
                enq(actions.release, { requestId: context.serving, self });
              }

              return { context: settled(context), target: "#binding.idle" };
            },
            src: "validate",
          },
        },
      },
      tags: ["busy"],
    },
    // The marker clears asked so far, in order; then idle again, or released if it is handing the session over.
    clearing: {
      invoke: {
        input: ({ context }) => ({
          clears: context.clears,
          session: context.session,
        }),
        onDone: ({ context, event }) => ({
          context: { ...context, clears: context.clears.slice(event.output) },
          target: context.yielding ? "released" : "idle",
        }),
        onError: ({ context }) => ({
          context: { ...context, clears: [] },
          target: context.yielding ? "released" : "idle",
        }),
        src: "clear",
      },
      // Handing over: the clears asked so far finish first, then the actor ends.
      on: {
        YIELD: ({ context }) => ({ context: { ...context, yielding: true } }),
      },
      tags: ["busy"],
    },
    // Custody moved on while the change was pending: the intent stays, and a new start goes ahead as usual.
    conflict: {
      after: { idle: { target: "released" } },
      always: ({ context }) =>
        context.clears.length ? { target: "clearing" } : undefined,
      on: {
        START: ({ context, event }) => ({
          context: {
            ...settled(context),
            accepted: event.requestId,
            serving: event.requestId,
            start: { actor: event.actor, request: event.request },
          },
          target: "changing",
        }),
      },
    },
    idle: {
      after: { idle: { target: "released" } },
      always: ({ context }) =>
        context.clears.length ? { target: "clearing" } : undefined,
      on: {
        START: ({ context, event }) => ({
          context: {
            ...settled(context),
            accepted: event.requestId,
            serving: event.requestId,
            start: { actor: event.actor, request: event.request },
          },
          target: "changing",
        }),
      },
    },
    recovering: {
      invoke: {
        input: ({ context }) => ({ session: context.session }),
        onDone: ({ context, event }) => {
          if (event.output.conflict) {
            return { context, target: "conflict" };
          }

          const { opened, plan, stale } = event.output;

          if (opened) {
            return {
              context: { ...context, opened, plan },
              target: "changing.retirePrior",
            };
          }

          // A marker still naming a reported review: cleared like any other, in `clearing`.
          return {
            context:
              stale === undefined
                ? context
                : { ...context, clears: [...context.clears, stale] },
            target: "idle",
          };
        },
        onError: { target: "idle" },
        src: "recover",
      },
      tags: ["busy"],
    },
    released: { type: "final" },
  },
});

/**
 * The session's Binding, behind this activation's Mailroom: `start` takes a review on for `actor`'s session, one change
 * at a time per session, and answers with what to tell the Liaison.
 */
export const bindings = Effect.fnUntraced(function* bindings(
  autoReport: AutoReporter,
  sealed: Sealed
) {
  const mailroom = yield* Mailroom;
  const bureau = yield* ReviewBureau;
  const host = yield* Host;
  const store = yield* Records;
  const starts = yield* mailroom.channel<string, Error>();
  const pending = yield* intents;

  /** Tells the session's Binding to clear its marker, once the Office below exists. */
  const teller =
    yield* Deferred.make<
      (session: SessionId, seal: SealId) => Effect.Effect<void>
    >();

  /**
   * Tells `session`'s Binding (bringing it up here if it must) to remove the session's marker if it still names
   * `seal`, without waiting: the tell queues behind that Binding's change in flight, which may be waiting on the very
   * review asking. It runs on the activation's own fiber (Mailroom `detach`), bounded by a tool's deadline, and ends
   * with the activation at the latest; one cut off leaves a marker naming a reported review, which the session's next
   * Binding clears as it comes up.
   */
  const clearMarker = (session: SessionId, seal: SealId) =>
    mailroom
      .detach(
        Deferred.await(teller).pipe(
          Effect.flatMap((tell) => tell(session, seal))
        )
      )
      .pipe(Effect.asVoid);

  const desk = BindingDesk.of(
    deskOf(
      (requestId, exit) =>
        requestId === undefined
          ? Effect.void
          : starts.reply(requestId, exit).pipe(Effect.asVoid),
      autoReport,
      sealed,
      clearMarker
    )
  );

  const office = yield* mailroom
    .office({
      accepted: (snapshot) => snapshot.context.accepted,
      busy: (snapshot) => snapshot.hasTag("busy"),
      cancel: (requestId) => ({ requestId, type: "cancel" as const }),
      claim: bindingClaim,
      hydrate: (session: SessionId) =>
        createEffectActor(bindingMachine, { input: { session } }),
      yielding: () => ({ type: "YIELD" as const }),
    })
    .pipe(Effect.provideService(BindingDesk, desk));

  yield* Deferred.succeed(teller, (session, seal) =>
    office
      .tell(session, { sealId: seal, type: "CLEAR_MARKER_IF" as const })
      .pipe(ignore(`could not clear the marker of ${session}`))
  );

  // A review's epilogue clears its owner's marker through the owner's Binding.
  yield* bureau.markers.clearWith(clearMarker);

  /** Brings the session's Binding up and waits until it has repaired what its intent left, if anything. */
  const recovered = (session: SessionId) =>
    office.observe(session).pipe(
      Stream.takeUntil((snapshot) => !snapshot.hasTag("busy")),
      Stream.runDrain,
      ignore(`could not repair the pending binding of ${session}`, "Warn")
    );

  /**
   * Whether an intent is this Location's to repair: one that names its Location is, for its own Location only; one
   * written before intents named theirs is, when a review it names is this Location's by the bureau's home rule.
   */
  const isHomeIntent = Effect.fnUntraced(function* isHomeIntent(
    intent: BindingIntent
  ) {
    if (intent.location !== undefined) {
      return intent.location === locationKey(host.location);
    }

    const mine = yield* bureau.mine;

    const named = yield* Effect.forEach(
      [
        intent.proposed,
        ...Option.toArray(Option.fromNullishOr(intent.priorSeal)),
      ],
      store.find
    );

    return named.some((seal) => seal !== undefined && mine(seal));
  });

  return {
    /**
     * Repairs every pending-binding intent a crash left that is this Location's (see `isHomeIntent`), one session at a
     * time; another Location's intents are left for its own activation.
     */
    recover: pending.all.pipe(
      Effect.flatMap((sessions) =>
        Effect.forEach(
          sessions,
          (session) =>
            pending.load(session).pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.void,
                  onSome: (intent) =>
                    isHomeIntent(intent).pipe(
                      Effect.flatMap((home) =>
                        home ? recovered(session) : Effect.void
                      )
                    ),
                })
              )
            ),
          { discard: true }
        )
      )
    ),
    start: (actor: Actor, request: SealInput) =>
      office.ask(starts, actor.session, (requestId) => ({
        actor,
        request,
        requestId,
        type: "START" as const,
      })),
  };
});
