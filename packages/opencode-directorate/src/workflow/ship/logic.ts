import { Layer, Schema } from "effect";

import { ShipDesk, ShipReplies } from "./desk.ts";
import { ShipIdentity } from "./effect/identity.ts";
import { ShipStamp } from "./effect/stamp.ts";
import { ShipEvidence } from "./host-evidence.ts";
import { MessageID } from "./job.ts";
import { ShipPrompt } from "./prompt.ts";
import { ShipStore, ShipWriter } from "./storage.ts";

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
