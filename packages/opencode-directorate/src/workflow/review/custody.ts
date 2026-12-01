import { DateTime, Schema } from "effect";

import { Liaison } from "../../feature/agents/agent.ts";
import type { Actor } from "../../feature/agents/agent.ts";
import { MessageIdSchema, SessionIdSchema } from "../../platform/host-id.ts";
import { Time } from "../../platform/stored.ts";
import type { EpochMillis } from "../../platform/stored.ts";
import type { Seal } from "../../seal/record.ts";
import { SealIdSchema } from "../../seal/seal-id.ts";

const list = Schema.Array;
const opt = Schema.optional;

export class AbandonRefused extends Schema.TaggedError<
  AbandonRefused,
  { readonly brand: unique symbol }
>()("AbandonRefused", { seal: SealIdSchema }) {
  override get message() {
    return `Only the owner of ${this.seal} can abandon it.`;
  }
}

export class Recovery extends Schema.Class<
  Recovery,
  { readonly brand: unique symbol }
>("directorate/Recovery")({
  admitted: opt(Schema.Boolean),
  admittedAt: opt(Time),
  id: MessageIdSchema,
  ownerSession: SessionIdSchema,
}) {
  admittedAs(at: DateTime.Utc) {
    return Recovery.make({ ...this, admitted: true, admittedAt: at });
  }

  admittedAtOrAfter(sample: typeof EpochMillis.Type) {
    return (
      this.admittedAt !== undefined &&
      DateTime.toEpochMillis(this.admittedAt) >= sample
    );
  }

  get admittedMillis() {
    return this.admittedAt
      ? DateTime.toEpochMillis(this.admittedAt)
      : -Infinity;
  }
}

export const Custody = Schema.Struct({
  abandoned: opt(Schema.Boolean),
  halted: opt(Schema.Boolean),
  host: opt(Schema.String),
  owner: Schema.String,
  ownerSession: opt(SessionIdSchema),
  pid: Schema.Finite,
  previousOwnerSessions: opt(list(SessionIdSchema)),
  recovery: opt(Recovery),
  resumedAt: opt(Time),
});

export const initialCustody = (
  owner: Actor | undefined,
  host: string | undefined,
  pid: number
) =>
  Custody.make({
    host,
    owner: owner?.agent ?? Liaison.id,
    ownerSession: owner?.session,
    pid,
  });

export const resumedBy = (
  seal: Seal,
  by: Actor,
  pid: number,
  at: DateTime.Utc
) => {
  const resumed = seal.withCustody({
    halted: false,
    owner: by.agent,
    ownerSession: by.session,
    pid,
    resumedAt: at,
  });

  if (!seal.ownerSession || seal.ownerSession === by.session) {
    return resumed;
  }

  return resumed.withCustody({
    previousOwnerSessions: [
      ...new Set([...(seal.previousOwnerSessions ?? []), seal.ownerSession]),
    ],
  });
};

export const halted = (seal: Seal) => seal.withCustody({ halted: true });

export const abandoned = (seal: Seal) => seal.withCustody({ abandoned: true });

export const waking = (seal: Seal, pid: number, recovery: Recovery) =>
  seal.withCustody({ pid, recovery });

export const recordWakeAdmitted = (
  seal: Seal,
  pid: number,
  recovery: Recovery,
  at: DateTime.Utc
) => seal.withCustody({ pid, recovery: recovery.admittedAs(at) });
