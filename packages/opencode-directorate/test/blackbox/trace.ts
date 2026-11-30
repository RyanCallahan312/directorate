import type { Schema } from "effect";

export type EventKind =
  | "barrier"
  | "callback.error"
  | "callback.return"
  | "fs.read"
  | "fs.write"
  | "history.read"
  | "hook.payload"
  | "host.defaultAgent"
  | "host.event"
  | "host.leaseLoss"
  | "host.lifecycle"
  | "host.seed"
  | "inbox.admit"
  | "inbox.attempt"
  | "inbox.error"
  | "inbox.return"
  | "instructions.read"
  | "instructions.remove"
  | "instructions.write"
  | "permission.assert"
  | "rpc.event"
  | "session.interrupt"
  | "session.read"
  | "session.wait"
  | "storage.error"
  | "storage.read"
  | "storage.remove"
  | "storage.scan"
  | "storage.write";

export interface RawEvent {
  /** Zero-based observation order, shared by every boundary in this run. */
  readonly order: number;
  /** Zero-based script step, or null for work outside the script. */
  readonly step: number | null;
  readonly kind: EventKind;
  readonly subject: string;
  readonly data: Schema.Json;
  /** Shared keys link observations across subjects; the direction comes from `order`. */
  readonly causes?: readonly string[];
}

export type FreshIdKind =
  | "epoch"
  | "leaseToken"
  | "message"
  | "pid"
  | "request"
  | "seal";

export interface FreshId {
  readonly kind: FreshIdKind;
  readonly raw: string;
  /** Deterministic operation provenance, not the position the observation happened to land in. */
  readonly origin: string;
}

export interface RawTrace {
  readonly events: readonly RawEvent[];
  readonly freshIds: readonly FreshId[];
  readonly deadLetters: number;
  /** Normalization metadata, not compared as ordinary observations. */
  readonly roots: {
    readonly repo: string;
    readonly state: string;
    readonly world: string;
  };
}

/** Use the JSON wire representation, but retain the useful fields of non-enumerable Errors. */
export const wire = <A>(data: A): Schema.Json => {
  const encoded = JSON.stringify(data, (_, value) =>
    value instanceof Error
      ? {
          message: value.message,
          name: value.name,
          ...Object.fromEntries(Object.entries(value)),
        }
      : value
  );

  return encoded === undefined ? null : JSON.parse(encoded);
};

export const recording = () => {
  const events: RawEvent[] = [];
  const freshIds: FreshId[] = [];
  let position: number | null = null;

  return {
    events,
    fresh: (kind: FreshIdKind, raw: string, origin: string) => {
      if (!freshIds.some((id) => id.kind === kind && id.raw === raw)) {
        freshIds.push({ kind, origin, raw });
      }
    },
    freshIds,
    observe: <A>(
      kind: EventKind,
      subject: string,
      data: A,
      causes?: readonly string[],
      step = position
    ) => {
      const event = {
        data: wire(data),
        kind,
        order: events.length,
        step,
        subject,
      };

      events.push(causes?.length ? { causes, ...event } : event);
    },
    position: (step: number | null) => {
      position = step;
    },
  };
};

export type Recording = ReturnType<typeof recording>;
