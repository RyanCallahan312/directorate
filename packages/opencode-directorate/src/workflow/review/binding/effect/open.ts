import { createEffectLogic } from "@xstate/effect";
import { DateTime, Effect, Struct } from "effect";

import { unresolved } from "../../../../feature/ledger/decide.ts";
import { resolve } from "../../../../feature/settings/file.ts";
import { SettingsStore } from "../../../../feature/settings/settings.ts";
import { ignore } from "../../../../platform/error.ts";
import { Host, ProcessIdentity } from "../../../../platform/platform.ts";
import { RecordDiscovery, Records } from "../../../../records/records.ts";
import { coverageSummary } from "../../../../seal/coverage.ts";
import type { Seal } from "../../../../seal/record.ts";
import type { SealId } from "../../../../seal/seal-id.ts";
import { ReviewDoor, SessionRouting, Takeover } from "../../../../seal/seal.ts";
import { recheckSummary, sealSummary } from "../../binding/summary.ts";
import { ReviewBureau } from "../../bureau.ts";
import { resumedBy } from "../../custody.ts";
import { rechecking, ReviewConflict, sealing } from "../../lifecycle.ts";
import { DEFAULT_REVIEW_SCOPE, REVIEW_SCOPE_TARGET } from "../../request.ts";
import { budget, isNormal, restarted, Window } from "../../window.ts";
import { BindingCancellationLatches } from "../cancellation-latches.ts";
import { bindingIntents } from "../intent.ts";
import { answering } from "../ports.ts";
import {
  OpenedBindingSchema,
  OpenInputSchema,
  OpenOutputSchema,
  ValidatedBindingSchema,
} from "../protocol.ts";

type OpenInput = typeof OpenInputSchema.Type;

type CaptureLatch = ReturnType<BindingCancellationLatches["Service"]["latch"]>;

const captureRecheck = Effect.fnUntraced(function* captureRecheck(
  input: OpenInput,
  earlier: Seal,
  latch: CaptureLatch
) {
  const { actor: a, request } = input.start;
  const bureau = yield* ReviewBureau;
  const store = yield* Records;

  const capturePlan = yield* rechecking({
    budgetMinutes: request.budget_minutes,
    id: input.proposed,
    ledger: yield* store.loadLedger(earlier.id),
    owner: a,
    prior: earlier,
    question: request.question,
  });

  const r = yield* bureau.capture(capturePlan.id, capturePlan.attempt, latch);

  return OpenedBindingSchema.cases.CapturedBinding.make({
    seal: r.seal,
    text: recheckSummary(earlier, r),
  });
});

const resumeReview = Effect.fnUntraced(function* resumeReview(
  { actor: a, request }: OpenInput["start"],
  resume: SealId
) {
  const door = yield* ReviewDoor;
  const store = yield* Records;
  const { pid } = yield* ProcessIdentity;

  const { seal, previousOwner } = yield* door.mutate(
    resume,
    Takeover.make({}),
    (review) =>
      Effect.gen(function* openContainment() {
        const s = review.seal;

        if (s.reportedAt) {
          return yield* new ReviewConflict({
            message: `${s.id} was already reported; directorate_report with this seal shows the saved directive. To re-check it after fixes, pass recheck: "${s.id}" instead.`,
          });
        }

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

  return OpenedBindingSchema.cases.ResumedBinding.make({
    previousOwner,
    seal,
    text: `Resumed containment \`${seal.id}\` (${seal.mode}): ${seal.description}. Observed ${cov.read}/${cov.total}; ${unresolved(yield* store.loadLedger(seal.id)).length} entries unresolved. Continue where it stopped: directorate_diff for unread regions, directorate_ledger_list for entries.`,
  });
});

const captureFresh = Effect.fnUntraced(function* captureFresh(
  input: OpenInput,
  latch: CaptureLatch
) {
  const { actor: a, request } = input.start;
  const host = yield* Host;
  const bureau = yield* ReviewBureau;
  const routing = yield* SessionRouting;
  const settings = yield* SettingsStore;
  const desk = yield* BindingCancellationLatches;

  const repo =
    request.repo ||
    (yield* routing.directory(a.session)) ||
    host.location.directory;

  yield* RecordDiscovery.use((discovery) => discovery.gc()).pipe(
    ignore("old seal cleanup failed", "Warn")
  );
  yield* desk.checkCancelled(input.requestId);
  const configured = (yield* settings.load(repo)).effective;

  const { mode, panel, budgetMinutes, lensesOff } = resolve(configured, {
    budgetMinutes: request.budget_minutes,
    mode: request.mode,
    panel: request.panel,
    panelModels: request.panel_models,
  });

  const capturePlan = yield* sealing({
    budgetMinutes,
    id: input.proposed,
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

  const seal = yield* bureau.capture(
    capturePlan.id,
    capturePlan.attempt,
    latch
  );

  return OpenedBindingSchema.cases.CapturedBinding.make({
    seal,
    text: sealSummary(seal),
  });
});

const opening = Effect.fnUntraced(function* opening(input: OpenInput) {
  const desk = yield* BindingCancellationLatches;
  yield* desk.checkCancelled(input.requestId);
  const latch = desk.latch(input.requestId);

  return yield* ValidatedBindingSchema.match(input.plan, {
    FreshBinding: () => captureFresh(input, latch),
    RecheckBinding: ({ earlier }) => captureRecheck(input, earlier, latch),
    ResumeBinding: ({ resume }) => resumeReview(input.start, resume),
  });
});

const bindingResumes = ValidatedBindingSchema.isAnyOf(["ResumeBinding"]);

const committedAnyway = Effect.fnUntraced(function* committedAnyway<E>(
  input: OpenInput,
  began: DateTime.Utc,
  failure: E
) {
  const store = yield* Records;
  const resumed = bindingResumes(input.plan);
  const seal = yield* store.find(input.proposed);

  const took =
    seal !== undefined &&
    seal.ownerSession === input.session &&
    (!resumed ||
      (seal.resumedAt !== undefined &&
        DateTime.isGreaterThanOrEqualTo(seal.resumedAt, began)));

  if (!took) {
    return yield* Effect.fail(failure);
  }

  const text = `${resumed ? "Resumed" : "Sealed"} containment \`${seal.id}\` (${seal.mode}): ${seal.description}. Read its state with directorate_ledger_list and directorate_diff before going on.`;

  return resumed
    ? OpenedBindingSchema.cases.ResumedBinding.make({
        previousOwner: seal.previousOwnerSessions?.at(-1),
        seal,
        text,
      })
    : OpenedBindingSchema.cases.CapturedBinding.make({ seal, text });
});

const LiveCommitReceipt = OpenOutputSchema.mapFields(Struct.omit(["start"]));

export const openLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* open() {
      const began = yield* DateTime.now;

      const opened = yield* opening(input).pipe(
        Effect.catch((error) => committedAnyway(input, began, error))
      );

      return {
        ...LiveCommitReceipt.make({
          opened,
          plan: input.plan,
          requestId: input.requestId,
        }),
        start: input.start,
      } satisfies typeof OpenOutputSchema.Type;
    }).pipe(
      Effect.tapError(() =>
        bindingIntents.pipe(
          Effect.flatMap((store) => store.clear(input.session))
        )
      ),
      (step) => answering(input.requestId, step)
    ),
  schemas: { input: OpenInputSchema, output: OpenOutputSchema },
});
