import { Layer, Schema } from "effect";

import { ShipDesk, ShipReplies } from "./desk.ts";
import { ShipIdentity } from "./effect/identity.ts";
import { ShipStamp } from "./effect/stamp.ts";
import { ShipEvidence } from "./host-evidence.ts";
import { MessageID } from "./job.ts";
import { ShipPrompt } from "./prompt.ts";
import { ShipStore, ShipWriter } from "./storage.ts";

export { RefusalSchema } from "./command.ts";

export {
  AdvanceMode,
  DecisionSchema,
  FaultDecision,
  ModeSchema,
  NoDecision,
  StartMode,
  SubmitDecision,
  WriteDecision,
} from "./decision.ts";

export {
  CommandTrigger,
  DeletedTrigger,
  EnqueuedTrigger,
  IdleTrigger,
  isCommandTrigger,
  isDeletedTrigger,
  isHookJob,
  JobKindSchema,
  JobSchema,
  MovedTrigger,
  PauseVerdict,
  ReconcileTrigger,
  RenderedTrigger,
  SealedTrigger,
  SettledTrigger,
  TerminalTrigger,
  TriggerFields,
  TriggerSchema,
  UnplanVerdict,
  UnqueueVerdict,
  VerdictSchema,
} from "./job.ts";

export type { Job, Verdict } from "./job.ts";

export { causeMessage } from "./command.ts";

export { ShipDesk } from "./desk.ts";

export {
  attachSealLogic,
  attachSealLogic as attached,
} from "./effect/attached.ts";

export { blocked } from "./effect/blocked.ts";

export { checkpointed } from "./effect/checkpointed.ts";

export { classified } from "./effect/classified.ts";

export { committed } from "./effect/committed.ts";

export { confirmed } from "./effect/confirmed.ts";

export { decided } from "./effect/decided.ts";

export { linked } from "./effect/linked.ts";

export { probed } from "./effect/probed.ts";

export { promoted } from "./effect/promoted.ts";

export { renderCommitted } from "./effect/render-committed.ts";

export { repaired } from "./effect/repaired.ts";

export { replanned } from "./effect/replanned.ts";

export {
  ReviewUnlinked,
  STAMP_DEADLINE,
  StampUnanswered,
} from "./effect/stamp.ts";

export { submitted } from "./effect/submitted.ts";

export { AdmissionAbandoned, AdmissionTimedOut, PromptGone } from "./prompt.ts";

export { STORAGE_DEADLINE, StorageUnanswered } from "./storage.ts";

export const RenderReplySchema = Schema.Struct({
  id: MessageID,
  text: Schema.String,
});

export type RenderReply = typeof RenderReplySchema.Type;

const sharedActivationDeskAndPrompt = ShipPrompt.layer.pipe(
  Layer.provideMerge(ShipDesk.layer),
  Layer.provideMerge(ShipReplies.layer)
);

export const shipCapabilities = Layer.mergeAll(
  ShipIdentity.layer,
  ShipEvidence.layer,
  ShipStamp.layer,
  ShipStore.layer,
  ShipWriter.layer,
  sharedActivationDeskAndPrompt
);
