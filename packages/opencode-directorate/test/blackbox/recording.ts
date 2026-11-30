import { Option, Schema } from "effect";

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

const sealPath =
  /\/(?<seal>directorate-\d{14}-[a-f\d]{6})\/(?<file>commit\.json|seal\.json)$/u;

const sealWire = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      gen: Schema.Int,
      id: Schema.String,
      ownerSession: Schema.optionalKey(Schema.String),
      recovery: Schema.optionalKey(
        Schema.Struct({ id: Schema.String, ownerSession: Schema.String })
      ),
      refreshes: Schema.Int,
      reportedAt: Schema.optionalKey(Schema.String),
    })
  )
);

const journalWire = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      ledger: Schema.String,
      seal: Schema.String,
    })
  )
);

const fileWrite = Schema.decodeUnknownOption(
  Schema.Struct({
    action: Schema.Literal("rename"),
    file: Schema.String,
    value: Schema.Struct({ text: Schema.String }),
  })
);

const seedWrite = Schema.decodeUnknownOption(
  Schema.Struct({ file: Schema.String })
);

export const generatedMessage = Schema.is(
  Schema.String.check(Schema.isPattern(/^msg_[\da-f]{12}[\dA-Za-z]{14}$/u))
);

const writtenSeal = (data: TraceValue) => {
  const write = fileWrite(data);

  if (Option.isNone(write)) {
    return;
  }

  const {
    file,
    value: { text },
  } = write.value;

  const target = sealPath.exec(file)?.groups;

  if (!target) {
    return;
  }

  const journal =
    target.file === "commit.json" ? journalWire(text) : Option.none();

  const decoded = sealWire(Option.isSome(journal) ? journal.value.seal : text);

  if (Option.isSome(decoded) && decoded.value.id === target.seal) {
    return { journal: Option.isSome(journal), seal: decoded.value };
  }
};

export const recording = () => {
  const events: RawEvent[] = [];
  const archives = new Map<string, TraceValue>();
  const freshIds: FreshId[] = [];
  const filings = new Map<string, Filing>();
  const knownSeals = new Set<string>();
  const sealCounts = new Map<string, number>();
  const recoveryCounts = new Map<string, number>();
  const recoveryBySeal = new Map<string, string>();
  let position = 0;

  const fresh = (
    kind: FreshId["kind"],
    value: string | number,
    origin: string
  ) => {
    if (
      !freshIds.some(
        (id) =>
          id.kind === kind && id.origin === origin && Object.is(id.value, value)
      )
    ) {
      freshIds.push({ kind, origin, value });
    }
  };

  const observeFile = (kind: string, data: TraceValue) => {
    if (kind === "host.seed") {
      const seed = seedWrite(data);

      if (Option.isSome(seed)) {
        const id = sealPath.exec(seed.value.file)?.groups?.seal;

        if (id) {
          knownSeals.add(id);
        }
      }

      return;
    }

    if (kind !== "fs.write") {
      return;
    }

    const written = writtenSeal(data);

    if (!written) {
      return;
    }

    const { journal, seal } = written;

    if (!knownSeals.has(seal.id)) {
      knownSeals.add(seal.id);

      if (
        journal &&
        seal.gen === 0 &&
        seal.refreshes === 0 &&
        seal.reportedAt === undefined &&
        seal.ownerSession
      ) {
        const ordinal = sealCounts.get(seal.ownerSession) ?? 0;
        sealCounts.set(seal.ownerSession, ordinal + 1);
        fresh("seal", seal.id, `capture:${seal.ownerSession}:${ordinal}`);
      }
    }

    const wake = seal.recovery;

    if (
      wake &&
      generatedMessage(wake.id) &&
      recoveryBySeal.get(seal.id) !== wake.id
    ) {
      const ordinal = recoveryCounts.get(wake.ownerSession) ?? 0;
      recoveryCounts.set(wake.ownerSession, ordinal + 1);
      recoveryBySeal.set(seal.id, wake.id);
      fresh("review-wake", wake.id, `wake:${wake.ownerSession}:${ordinal}`);
    }
  };

  return {
    archives,
    events,
    filings,
    fresh,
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
      const encoded = wire(data);
      observeFile(kind, encoded);
      events.push({
        data: encoded,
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
