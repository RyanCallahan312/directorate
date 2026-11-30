import { Schema } from "effect";

import type { RawTrace, TraceValue } from "../test/blackbox/trace.ts";

const Edit = Schema.Struct({
  file: Schema.String.check(
    Schema.isPattern(/^src\/(?:[\w-]+\/)*[\w-]+\.ts$/u)
  ),
  find: Schema.Union([
    Schema.String.check(Schema.isMinLength(1)),
    Schema.instanceOf(RegExp),
  ]),
  replace: Schema.String,
});

const ControlSchema = Schema.Struct({
  edits: Schema.Array(Edit).check(Schema.isMinLength(1)),
  guards: Schema.Array(
    Schema.Struct({ file: Schema.String, title: Schema.String })
  ),
  id: Schema.String,
});

export type Control = typeof ControlSchema.Type;

export const decodeCatalog = Schema.decodeUnknownSync(
  Schema.Struct({ controls: Schema.Array(ControlSchema) })
);

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const RawId = Schema.Union([Schema.String, Schema.Finite]);

const Filing = { at: RawId, seal: Schema.String };

const RawTraceSchema = Schema.Struct({
  deadLetters: Count,
  events: Schema.Array(
    Schema.Struct({
      causal: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            key: Schema.String,
            phase: Schema.Literals(["intent", "attempt", "commit", "answer"]),
          })
        )
      ),
      data: Schema.Json,
      filing: Schema.optionalKey(
        Schema.Struct({
          ...Filing,
          id: Schema.String,
          phase: Schema.Literals(["attempt", "admitted"]),
        })
      ),
      kind: Schema.String.check(Schema.isMinLength(1)),
      order: Count,
      step: Count,
      subject: Schema.String.check(Schema.isMinLength(1)),
    })
  ),
  filingReplay: Schema.optionalKey(Schema.Struct(Filing)),
  freshIds: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals([
        "pid",
        "lease-token",
        "epoch",
        "request",
        "seal",
        "ship-message",
        "review-wake",
      ]),
      origin: Schema.String,
      value: RawId,
    })
  ),
  roots: Schema.Struct({
    HOME: Schema.optionalKey(Schema.String),
    REPO: Schema.optionalKey(Schema.String),
    STATE: Schema.optionalKey(Schema.String),
  }),
});

export const decodeRawTrace: (wire: TraceValue) => RawTrace =
  Schema.decodeUnknownSync(RawTraceSchema, { onExcessProperty: "error" });

export const isShipStorage = Schema.is(
  Schema.Struct({
    key: Schema.String,
    previous: Schema.optionalKey(Schema.Json),
    value: Schema.optionalKey(Schema.Json),
  })
);

const uuid = Schema.String.check(Schema.isUUID());

export const isShipIntent = Schema.is(
  Schema.Struct({
    admitting: Schema.optionalKey(Schema.Boolean),
    boot: uuid,
    id: uuid,
    inbox: Schema.Struct({ continuation: Schema.Boolean, id: Schema.String }),
    reason: Schema.optionalKey(Schema.String),
    startedAt: Schema.Finite,
    status: Schema.String,
  })
);

const Receipt = Schema.Struct({
  action: Schema.optionalKey(Schema.Literals(["deliver", "cancel"])),
  op: Schema.String,
  task: Schema.optionalKey(Schema.String),
});

export const decodeReceipt: (wire: TraceValue) => typeof Receipt.Type =
  Schema.decodeUnknownSync(Receipt, { onExcessProperty: "error" });

const Row = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      op: Schema.Literal("hello"),
      pid: Schema.Int.check(Schema.isGreaterThan(0)),
      version: Schema.Literal(1),
    }),
    Schema.Struct({
      op: Schema.Literal("result"),
      scriptHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
      seq: Count,
      trace: Schema.Json,
    }),
    Schema.Struct({ count: Count, op: Schema.Literal("done") }),
  ])
);

export const decodeRow: (line: string) => typeof Row.Type = Schema.decodeSync(
  Row,
  { onExcessProperty: "error" }
);

export type ResultRow = Extract<typeof Row.Type, { op: "result" }>;

export const decodeReplayEnvelope: (json: string) => Schema.JsonObject =
  Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject));
