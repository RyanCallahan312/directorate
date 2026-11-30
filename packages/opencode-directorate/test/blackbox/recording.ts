import type { Filing, FreshId, RawEvent, TraceValue } from "./trace.ts";

declare global {
  interface JSON {
    readonly rawJSON: (text: string) => { readonly rawJSON: string };
  }
}

export interface Roots {
  readonly home: string;
  readonly repo: string;
  readonly state: string;
  readonly world: string;
}

export type Causal = NonNullable<RawEvent["causal"]>[number];

export type FilingNotice = NonNullable<RawEvent["filing"]>;

const wire = <A>(data: A): TraceValue => {
  const encoded = JSON.stringify(data, (_, value) => {
    if (Object.is(value, -0)) {
      return JSON.rawJSON("-0");
    }

    if (value instanceof Error) {
      return {
        message: value.message,
        name: value.name,
        ...Object.fromEntries(Object.entries(value)),
      };
    }

    return value;
  });

  return encoded === undefined ? null : JSON.parse(encoded);
};

export const recording = () => {
  const events: RawEvent[] = [];
  const archives = new Map<string, TraceValue>();
  const freshIds: FreshId[] = [];
  const filings = new Map<string, Filing>();
  let position = 0;

  return {
    archives,
    events,
    filings,
    fresh: (kind: FreshId["kind"], value: string | number, origin: string) => {
      if (!freshIds.some((id) => id.kind === kind && id.value === value)) {
        freshIds.push({ kind, origin, value });
      }
    },
    freshIds,
    observe: <A>(
      kind: string,
      subject: string,
      data: A,
      metadata?: {
        causal?: NonNullable<RawEvent["causal"]>;
        filing?: FilingNotice;
      },
      step = position
    ) => {
      events.push({
        data: wire(data),
        kind,
        order: events.length,
        step,
        subject,
        ...metadata,
      });
    },
    position: (step: number) => {
      position = step;
    },
    step: () => position,
  };
};

export type Recording = ReturnType<typeof recording>;
