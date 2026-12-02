import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import {
  epilogue,
  LiaisonFiling,
  noticeId as stableNoticeId,
  UnattendedFiling,
} from "../../../feature/report/report.ts";
import { ignore, warnUnlessInterrupted } from "../../../platform/error.ts";
import { Host, hostLocationKey } from "../../../platform/platform.ts";
import { ReportPublication } from "../../../records/records.ts";
import type { Seal } from "../../../seal/record.ts";
import { SealInputSchema, EpilogueOutputSchema } from "../protocol.ts";

export const notifyRecoveredReview = Effect.fnUntraced(
  function* notifyRecoveredReview(seal: Seal, md: string) {
    const host = yield* Host;

    if (!seal.ownerSession) {
      return;
    }

    const { parentID } = yield* host.session.get({
      sessionID: seal.ownerSession,
    });

    if (!parentID) {
      return;
    }

    const parent = yield* host.session.get({ sessionID: parentID });

    if (
      hostLocationKey(parent.location) === hostLocationKey(host.location) &&
      !parent.time.archived &&
      !parent.revert
    ) {
      yield* host.session.synthetic({
        id: yield* stableNoticeId(seal, "recovered"),
        resume: false,
        sessionID: parentID,
        text: `The Directorate finished the recovered review ${seal.id}:\n\n${md}`,
      });
    }
  },
  warnUnlessInterrupted("could not deliver the recovered Directive")
);

export const epilogueLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* finish() {
      const store = yield* ReportPublication;
      const { seal } = input;

      if (!seal) {
        return;
      }

      const md = yield* store.readReport(seal.id);

      yield* epilogue({ recovered: notifyRecoveredReview })(
        seal,
        md,
        seal.autoReported
          ? UnattendedFiling.make({
              reason: seal.directive?.reasons.at(-1) ?? "",
            })
          : LiaisonFiling.make({})
      );

      yield* store.epilogueDone(seal.id);
    }).pipe(ignore(`could not finish the filing of ${input.id}`, "Warn")),
  schemas: { input: SealInputSchema, output: EpilogueOutputSchema },
});
