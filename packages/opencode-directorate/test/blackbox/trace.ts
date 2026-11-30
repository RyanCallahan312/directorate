export type TraceValue =
  | boolean
  | number
  | string
  | null
  | readonly TraceValue[]
  | { readonly [key: string]: TraceValue };

export interface FreshId {
  readonly kind:
    | "pid"
    | "lease-token"
    | "epoch"
    | "request"
    | "seal"
    | "ship-message"
    | "review-wake";
  // Stable logical creation site and occurrence, not an observed interleaving or a raw ID.
  readonly origin: string;
  readonly value: string | number;
}

export interface Filing {
  readonly seal: string;
  readonly at: string | number;
}

export interface RawEvent {
  readonly order: number;
  readonly step: number;
  // Reserved kinds: "barrier" (quiescent), "reply" (one caller outcome).
  readonly kind: string;
  // Use the owning aggregate rather than the endpoint, e.g. `review:<seal>`, `ship:<session>`.
  readonly subject: string;
  readonly data: TraceValue;
  readonly causal?: readonly {
    readonly phase: "intent" | "attempt" | "commit" | "answer";
    // Same logical operation at both endpoints; record the actual event, never infer its order.
    readonly key: string;
  }[];
  readonly filing?: Filing & {
    readonly phase: "attempt" | "admitted";
    readonly id: string;
  };
}

export interface RawTrace {
  readonly events: readonly RawEvent[];
  readonly freshIds: readonly FreshId[];
  readonly deadLetters: number;
  readonly roots: Readonly<Partial<Record<"STATE" | "REPO" | "HOME", string>>>;
  // Script-selected witness, not inferred from a successful replay.
  readonly filingReplay?: Filing;
}
