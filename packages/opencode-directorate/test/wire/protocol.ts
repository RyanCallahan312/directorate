import { Schema } from "effect";

export const pairStops = [
  "journal-rename",
  "ledger-rename",
  "seal-rename",
  "journal-remove",
  "none",
] as const;

export type PairStop = (typeof pairStops)[number];

const WireCaseSchema = Schema.Struct({
  id: Schema.String,
  format: Schema.Literals(["seal", "ledger", "settings"]),
  text: Schema.String,
});

export type WireCase = typeof WireCaseSchema.Type;

export type WireFormat = WireCase["format"];

const WireResultSchema = Schema.Struct({
  id: Schema.String,
  text: Schema.optionalKey(Schema.String),
  rejected: Schema.optionalKey(Schema.Literal(true)),
});

export type WireResult = typeof WireResultSchema.Type;

const PairChangeSchema = Schema.Struct({
  root: Schema.String,
  oldSeal: Schema.String,
  oldLedger: Schema.String,
  seal: Schema.String,
  ledger: Schema.String,
  stop: Schema.Literals(pairStops),
});

export type PairChange = typeof PairChangeSchema.Type;

const archive = { root: Schema.String, seal: Schema.String };
const pairs = Schema.Array(PairChangeSchema);

const RequestSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("wire"),
    cases: Schema.Array(WireCaseSchema),
    directory: Schema.String,
    sample: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({ op: Schema.Literal("pair-write"), pairs }),
  Schema.Struct({ op: Schema.Literal("pair-read"), pairs }),
  Schema.Struct({ op: Schema.Literal("pair-reopen"), pairs }),
  Schema.Struct({
    op: Schema.Literal("archive"),
    ...archive,
    ledger: Schema.String,
  }),
  Schema.Struct({ op: Schema.Literal("archive-existing"), ...archive }),
  Schema.Struct({
    op: Schema.Literal("lease-write"),
    root: Schema.String,
    tokens: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    op: Schema.Literal("lease-read"),
    root: Schema.String,
    texts: Schema.Array(Schema.String),
  }),
]);

export type Request = typeof RequestSchema.Type;

export const decodeRequest = Schema.decodeSync(
  Schema.fromJsonString(RequestSchema)
);

const files = {
  journal: Schema.NullOr(Schema.String),
  ledger: Schema.NullOr(Schema.String),
  seal: Schema.NullOr(Schema.String),
};

const archived = Schema.Struct({ file: Schema.String, message: Schema.String });
const contents = { ledger: Schema.String, seal: Schema.String };

const responses = {
  archive: archived,
  "archive-existing": archived,
  "lease-read": Schema.Array(Schema.Boolean),
  "lease-write": Schema.Array(Schema.String),
  "pair-read": Schema.Array(
    Schema.Struct({ ...contents, settled: Schema.Struct(files) })
  ),
  "pair-reopen": Schema.Array(
    Schema.Struct({ ...contents, report: Schema.optionalKey(Schema.String) })
  ),
  "pair-write": Schema.Array(
    Schema.Struct({ ...files, hit: Schema.Finite, rejected: Schema.Boolean })
  ),
  wire: Schema.Struct({
    sampled: Schema.Array(WireCaseSchema),
    written: Schema.Array(WireResultSchema),
  }),
} satisfies Record<Request["op"], Schema.Top>;

export type Responses = {
  readonly [Op in keyof typeof responses]: (typeof responses)[Op]["Type"];
};

type ReplySchemas = {
  readonly [Op in keyof Responses]: Schema.Codec<Responses[Op], Responses[Op]>;
};

const replySchemas: ReplySchemas = responses;

const decodeResult = <A>(schema: Schema.Codec<A, A>, input: Schema.Json): A =>
  Schema.decodeUnknownSync(schema)(input);

export const decodeReply = <Op extends keyof Responses>(
  op: Op,
  text: string
) => {
  const reply = Schema.decodeSync(
    Schema.fromJsonString(
      Schema.Struct({ pid: Schema.Int, result: Schema.Json })
    )
  )(text);

  return {
    pid: reply.pid,
    result: decodeResult<Responses[Op]>(replySchemas[op], reply.result),
  };
};
