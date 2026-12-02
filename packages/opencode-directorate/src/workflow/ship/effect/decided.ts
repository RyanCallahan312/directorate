import { SessionMessage } from "@opencode/schema/session-message";
import { createEffectLogic } from "@xstate/effect";
import { Cause, Effect, Option } from "effect";

import type { SessionId } from "../../../platform/host-id.ts";
import { currentEpochMillis } from "../../../platform/stored.ts";
import { reviewRequest } from "../../review/request.ts";
import { ShipIdSchema } from "../../review/ship-link.ts";
import { causeMessage, describe } from "../command.ts";
import {
  FaultDecision,
  ModeSchema,
  NoDecision,
  SubmitDecision,
  WriteDecision,
} from "../decision.ts";
import type { AdvanceMode, StartMode } from "../decision.ts";
import { ShipDesk } from "../desk.ts";
import { checkpointID, superseded } from "../evidence.ts";
import { admission, relocated } from "../handoff.ts";
import { ShipEvidence } from "../host-evidence.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";
import {
  completed,
  isActive,
  paused,
  proceeding,
  ReviewStep,
  startShip,
  stopped,
} from "../state.ts";
import type { ShipState } from "../state.ts";
import { ShipDecisionSchema, shipKickoff } from "../step.ts";
import { ShipIdentity } from "./identity.ts";

const submitFor = (evidence: ShipEvidence["Service"], sessionID: SessionId) =>
  Effect.fnUntraced(function* submit(
    next: ShipState,
    text: string,
    manual: boolean,
    attachments: boolean
  ) {
    const messages = manual ? [] : yield* evidence.history(sessionID);
    const id = SessionMessage.ID.create();

    const admitted = admission(next, {
      attachments,
      checkpoint: checkpointID(messages),
      id,
      manual,
      superseded: superseded(messages, next.id, next.origin),
      text,
    });

    if (!admitted) {
      return NoDecision.make({});
    }

    return "paused" in admitted
      ? WriteDecision.make({ ship: admitted.paused })
      : SubmitDecision.make({ id, manual, text, ...admitted });
  });

const advanceFor =
  (evidence: ShipEvidence["Service"], sessionID: SessionId) =>
  ({ from, manual, pausesOnDefect }: AdvanceMode) => {
    const advance = Effect.gen(function* advance() {
      const session = yield* evidence.session(sessionID);

      if (session.elsewhere) {
        return WriteDecision.make({ ship: paused(from, relocated) });
      }

      const { current, decision: step } = yield* evidence.decide(
        sessionID,
        from,
        manual
      );

      const next = ShipDecisionSchema.match(step, {
        Conclude: ({ reason }) => completed(current, reason),
        Pause: ({ reason, text }) => stopped(current, reason, text),
        Proceed: ({ reason, step: taken }) =>
          proceeding(current, reason, taken),
      });

      if (isActive(next)) {
        return yield* submitFor(evidence, sessionID)(
          next,
          step.text,
          manual,
          false
        );
      }

      return WriteDecision.make({
        ship: next,
        status: manual
          ? `${describe(next)}\nNo continuation was sent.`
          : undefined,
      });
    });

    return pausesOnDefect
      ? advance.pipe(
          Effect.catchCauseIf(Cause.hasDies, (cause) =>
            Effect.succeed(FaultDecision.make({ message: causeMessage(cause) }))
          )
        )
      : advance;
  };

const startFor =
  (identity: ShipIdentity["Service"], submit: ReturnType<typeof submitFor>) =>
  ({ attachments, request }: StartMode) =>
    Effect.gen(function* start() {
      const id = ShipIdSchema.make(yield* identity.uuid);

      const kickoff = shipKickoff(
        yield* reviewRequest(request, "defaults"),
        id
      );

      const activeBeforeSubmission = startShip({
        ...identity.run,
        id,
        request,
        startedAt: yield* currentEpochMillis,
        step: ReviewStep.make({}),
      });

      return yield* submit(activeBeforeSubmission, kickoff, true, attachments);
    });

export const decided = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* decide() {
      const desk = yield* ShipDesk;
      const evidence = yield* ShipEvidence;
      const identity = yield* ShipIdentity;
      const { job, mode, sessionID } = input;

      const decision = ModeSchema.match(mode, {
        Advance: advanceFor(evidence, sessionID),
        Start: startFor(identity, submitFor(evidence, sessionID)),
      });

      const value = yield* desk.answerOnFailure(job, decision);

      return {
        input,
        value: Option.getOrElse(value, () => NoDecision.make({})),
      };
    }),
  schemas: { input: InvokeInputs.decided, output: InvokeOutputs.decided },
});
