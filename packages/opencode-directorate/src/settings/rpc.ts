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

export const DirectorateRpc = Rpc.define({
  events: {},
  id: "directorate",
  methods: {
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
