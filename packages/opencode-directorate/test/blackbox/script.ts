import { createHash } from "node:crypto";

import { Schema } from "effect";

const Key = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));

const Agent = Schema.Literals([
  "build",
  "directorate_auditor",
  "directorate_compliance",
  "directorate_liaison",
  "directorate_seat",
]);

const Tool = Schema.Literals([
  "directorate_configure",
  "directorate_coverage",
  "directorate_diff",
  "directorate_export",
  "directorate_export_list",
  "directorate_grep",
  "directorate_history",
  "directorate_ledger_add",
  "directorate_ledger_list",
  "directorate_ledger_verdict",
  "directorate_ls",
  "directorate_note",
  "directorate_read",
  "directorate_refresh",
  "directorate_report",
  "directorate_seal",
  "directorate_wait",
]);

const Hook = Schema.Literals([
  "permission.evaluate",
  "session.compaction",
  "session.context",
  "session.experimental.idle",
  "session.generate",
  "tool.execute.after",
  "tool.execute.before",
]);

const task = Schema.optionalKey(Key);

const session = Schema.String.check(
  Schema.isPattern(/^ses_[A-Za-z0-9_-]{1,80}$/u)
);

const notification = Schema.Literals(["emit", "miss", "repeat"]);

const HoldPointSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literals([
      "sessionGet",
      "sessionHistory",
      "instructionRead",
      "permissionAssert",
      "permissionAsserted",
    ]),
    session,
  }),
  Schema.Struct({
    key: Key,
    kind: Schema.Literals(["storageRead", "storageWrite"]),
  }),
  Schema.Struct({ kind: Schema.Literal("admission"), session }),
  Schema.Struct({ kind: Schema.Literal("event") }),
]);

export type HoldPoint = typeof HoldPointSchema.Type;

const StepSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("activate"), task }),
  Schema.Struct({ op: Schema.Literal("close"), task }),
  Schema.Struct({ op: Schema.Literal("reload"), task }),
  Schema.Struct({ op: Schema.Literal("leaseLoss") }),
  Schema.Struct({
    fixture: Schema.Literal("filingReplay"),
    op: Schema.Literal("seedStored"),
    seal: Key,
    session,
  }),
  Schema.Struct({
    agent: Agent,
    bindSeal: Schema.optionalKey(Key),
    input: Schema.JsonObject,
    name: Tool,
    op: Schema.Literal("tool"),
    session,
    task,
  }),
  Schema.Struct({
    delivery: Schema.Literals(["queue", "steer"]),
    name: Schema.Literals([
      "directorate-export",
      "directorate-review",
      "directorate-ship",
    ]),
    op: Schema.Literal("command"),
    session,
    task,
    text: Schema.String,
  }),
  Schema.Struct({
    name: Hook,
    op: Schema.Literal("hook"),
    payload: Schema.JsonObject,
    session,
    task,
  }),
  Schema.Struct({
    method: Schema.Literal("settings"),
    op: Schema.Literal("rpc"),
    task,
  }),
  Schema.Struct({
    input: Schema.JsonObject,
    method: Schema.Literal("write"),
    op: Schema.Literal("rpc"),
    task,
  }),
  Schema.Struct({
    agent: Agent,
    notification,
    op: Schema.Literal("sessionCreate"),
    parent: Schema.optionalKey(Key),
    session,
    task,
    titleFromCall: Schema.optionalKey(Key),
  }),
  Schema.Struct({
    notification,
    op: Schema.Literal("sessionDelete"),
    session,
    task,
  }),
  Schema.Struct({
    message: Key,
    notification,
    op: Schema.Literal("inboxEnqueue"),
    session,
    task,
    text: Schema.String,
  }),
  Schema.Struct({
    action: Schema.Literals(["deliver", "cancel"]),
    message: Key,
    notification,
    op: Schema.Literal("inboxSettle"),
    session,
    task,
  }),
  Schema.Struct({
    notification,
    op: Schema.Literal("execution"),
    outcome: Schema.Literals(["started", "succeeded", "failed", "interrupted"]),
    session,
    task,
  }),
  Schema.Struct({
    notification,
    op: Schema.Literal("idle"),
    session,
    task,
  }),
  Schema.Struct({
    op: Schema.Literal("edit"),
    path: Schema.Literals(["src/a.ts", "src/b.ts"]),
    text: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literals([
      "intent",
      "refuse",
      "lost",
      "uncertain",
      "ack",
      "crash",
    ]),
    op: Schema.Literal("fault"),
    session,
  }),
  Schema.Struct({
    after: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
    ),
    op: Schema.Literal("hold"),
    point: HoldPointSchema,
    slot: Key,
  }),
  Schema.Struct({ op: Schema.Literal("entered"), slot: Key }),
  Schema.Struct({ op: Schema.Literal("release"), slot: Key }),
  Schema.Struct({ op: Schema.Literal("join"), task: Key }),
  Schema.Struct({
    ms: Schema.Int.check(Schema.isBetween({ maximum: 86_400_000, minimum: 1 })),
    op: Schema.Literal("advance"),
  }),
  Schema.Struct({ op: Schema.Literal("barrier") }),
]);

export type Step = typeof StepSchema.Type;

const ScriptSchema = Schema.Struct({
  steps: Schema.Array(StepSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(128)
  ),
});

export type Script = typeof ScriptSchema.Type;

const isJsonObject = Schema.is(Schema.JsonObject);

export const hashScript = (script: Script): string =>
  createHash("sha256")
    .update(
      JSON.stringify(script, (_, value: Schema.Json) =>
        isJsonObject(value)
          ? Object.fromEntries(
              Object.entries(value).toSorted(([a], [b]) =>
                a < b ? -1 : Number(a > b)
              )
            )
          : value
      )
    )
    .digest("hex");

const RunRequestSchema = Schema.Struct({
  op: Schema.Literal("run"),
  script: ScriptSchema,
  scriptHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}).check(
  Schema.makeFilter(
    (request) =>
      request.scriptHash === hashScript(request.script) ||
      `Script hash mismatch at sequence ${request.seq}`
  )
);

export type RunRequest = typeof RunRequestSchema.Type;

export const decodeRunRequest = Schema.decodeUnknownSync(RunRequestSchema, {
  onExcessProperty: "error",
});
