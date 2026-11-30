import assert from "node:assert/strict";

import { DateTime, Schema } from "effect";

import { Actor } from "../../../src/feature/agents/agent.ts";
import {
  CallIdSchema,
  MessageIdSchema,
  SessionIdSchema,
} from "../../../src/platform/host-id.ts";
import { Seal, SealJson } from "../../../src/seal/record.ts";
import { Region } from "../../../src/seal/region.ts";

export const epoch = 1_767_225_600_000;
export const at = (offset: number) => DateTime.makeUnsafe(epoch + offset);
export const session = (n: number) => SessionIdSchema.make(`ses_${n}`);
export const message = (n: number) => MessageIdSchema.make(`msg_${n}`);
export const call = (n: number) => CallIdSchema.make(`call_${n}`);

export const actor = (role: "auditor" | "compliance" | "liaison", n: number) =>
  Actor.make({ agent: `directorate_${role}`, session: session(n) });

export const region = (ownerRead = false) =>
  Region.make({
    file: "src/a.ts",
    id: "R1",
    newEnd: 2,
    newStart: 1,
    ownerRead,
    patchEnd: 2,
    patchStart: 1,
    readBy: [],
  });

const isSeal = Schema.is(Seal);
export const encodeSeal = Schema.encodeSync(SealJson);
const decodeSeal = Schema.decodeSync(SealJson);

export const validSeal = (seal: Seal) => {
  assert.ok(isSeal(seal), "revision is a valid Seal");
  const bytes = encodeSeal(seal);
  assert.equal(encodeSeal(decodeSeal(bytes)), bytes);
};
