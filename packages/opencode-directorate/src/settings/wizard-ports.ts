import { Schema } from "effect";
import type { Effect } from "effect";

import { SettingsFailureSchema } from "#settings/file.ts";
import type { SettingsView, WriteInput, WriteResult } from "#settings/rpc.ts";

const ChoiceLabelSchema = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  disabled: Schema.optionalKey(Schema.Boolean),
  group: Schema.optionalKey(Schema.String),
  title: Schema.String,
});

export type DialogChoice<V> = typeof ChoiceLabelSchema.Type & {
  readonly value: V;
};

const SelectDialogSchema = Schema.Struct({
  placeholder: Schema.optionalKey(Schema.String),
  title: Schema.String,
});

const PromptDialogSchema = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  title: Schema.String,
  value: Schema.optionalKey(Schema.String),
});

const ConfirmDialogSchema = Schema.Struct({
  cancel: Schema.String,
  confirm: Schema.String,
  description: Schema.String,
  title: Schema.String,
});

const AlertDialogSchema = Schema.Struct({
  description: Schema.String,
  title: Schema.String,
});

const ToastVariantSchema = Schema.Literals(["success", "warning", "error"]);

export const isWarning = Schema.is(ToastVariantSchema.pick(["warning"]));

const ToastSchema = Schema.Struct({
  description: Schema.String,
  title: Schema.optionalKey(Schema.String),
  variant: ToastVariantSchema,
});

export interface Dialogs {
  select: <V>(
    options: typeof SelectDialogSchema.Type & {
      readonly current?: V | undefined;
      readonly options: readonly DialogChoice<V>[];
    }
  ) => Effect.Effect<V | undefined, SettingsError>;
  prompt: (
    options: typeof PromptDialogSchema.Type
  ) => Effect.Effect<string | undefined, SettingsError>;
  confirm: (
    options: typeof ConfirmDialogSchema.Type
  ) => Effect.Effect<boolean | undefined, SettingsError>;
  alert: (
    options: typeof AlertDialogSchema.Type
  ) => Effect.Effect<void, SettingsError>;
  toast: (
    options: typeof ToastSchema.Type
  ) => Effect.Effect<void, SettingsError>;
  path: (path: string) => string;
}

export const backend = (
  settings: Effect.Effect<SettingsView, SettingsError>,
  write: (
    input: Required<WriteInput>
  ) => Effect.Effect<WriteResult, SettingsError>
) => ({ settings, write });

export type Backend = ReturnType<typeof backend>;

export class SettingsError extends Schema.TaggedError<
  SettingsError,
  { readonly brand: unique symbol }
>()("DirectorateSettingsError", {
  message: Schema.String,
  reason: Schema.optionalKey(SettingsFailureSchema),
}) {}
