import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";

import {
  SettingsFailureSchema,
  SettingsSchema,
  SettingsScopeSchema,
} from "#settings/file.ts";

const std = Schema.toStandardSchemaV1;

const SettingsRejectionSchema = Schema.Struct({
  reason: Schema.optionalKey(SettingsFailureSchema),
});

const rejected = { rejected: std(SettingsRejectionSchema) };

const SettingsViewSchema = Schema.Struct({
  effective: Schema.String,
  files: Schema.Struct({
    global: Schema.optionalKey(Schema.String),
    project: Schema.optionalKey(Schema.String),
  }),
  global: SettingsSchema,
  models: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      ref: Schema.String,
      variants: Schema.Array(Schema.String),
    })
  ),
  project: SettingsSchema,
});

export type SettingsView = typeof SettingsViewSchema.Type;

const WriteResultSchema = Schema.Struct({
  effective: Schema.String,
  path: Schema.String,
  removed: Schema.Boolean,
});

export type WriteResult = typeof WriteResultSchema.Type;

const WriteInputSchema = Schema.Struct({
  previous: Schema.optionalKey(SettingsSchema),
  scope: SettingsScopeSchema,
  settings: SettingsSchema,
});

export type WriteInput = typeof WriteInputSchema.Type;

const StepInputSchema = Schema.Struct({
  snapshot: SettingsViewSchema,
  answers: Schema.Array(
    Schema.Union([Schema.String, Schema.Boolean, Schema.Null])
  ).check(Schema.isMaxLength(256)),
});

export type StepInput = typeof StepInputSchema.Type;

const StepSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("done") }),
  Schema.Struct({ kind: Schema.Literal("save"), input: WriteInputSchema }),
  Schema.Struct({
    kind: Schema.Literals(["alert", "prompt", "confirm", "toast", "select"]),
    title: Schema.String,
    body: Schema.optionalKey(Schema.String),
    initial: Schema.optionalKey(Schema.String),
    confirmLabel: Schema.optionalKey(Schema.String),
    cancelLabel: Schema.optionalKey(Schema.String),
    value: Schema.optionalKey(Schema.String),
    options: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          label: Schema.String,
          value: Schema.String,
          description: Schema.optionalKey(Schema.String),
          group: Schema.optionalKey(Schema.String),
        })
      )
    ),
  }),
]);

export type Step = typeof StepSchema.Type;

export const DirectorateRpc = Rpc.define({
  events: {},
  id: "directorate",
  methods: {
    step: {
      input: std(StepInputSchema),
      output: std(StepSchema),
      errors: rejected,
    },
    settings: {
      errors: rejected,
      input: std(Schema.Undefined),
      output: std(SettingsViewSchema),
    },
    write: {
      errors: rejected,
      input: std(WriteInputSchema),
      output: std(WriteResultSchema),
    },
  },
});
