import { Schema } from "effect";
import type { Effect } from "effect";

import { SettingsFailureSchema } from "./file.ts";
import type { SettingsView, WriteInput, WriteResult } from "./rpc.ts";

/** How a choice in a select reads. A host without disabled options leaves disabled ones out. */
const ChoiceLabelSchema = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  disabled: Schema.optionalKey(Schema.Boolean),
  group: Schema.optionalKey(Schema.String),
  title: Schema.String,
});

/** One choice in a select: how it reads, and the value it stands for. */
export type DialogChoice<V> = typeof ChoiceLabelSchema.Type & {
  readonly value: V;
};

/** A select's title and the hint it shows before a choice. */
const SelectDialogSchema = Schema.Struct({
  placeholder: Schema.optionalKey(Schema.String),
  title: Schema.String,
});

/** A text prompt: its title, its help, and the text it starts with. */
const PromptDialogSchema = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  title: Schema.String,
  value: Schema.optionalKey(Schema.String),
});

/** A question and the labels of its two answers. */
const ConfirmDialogSchema = Schema.Struct({
  cancel: Schema.String,
  confirm: Schema.String,
  description: Schema.String,
  title: Schema.String,
});

/** A message the user dismisses. */
const AlertDialogSchema = Schema.Struct({
  description: Schema.String,
  title: Schema.String,
});

/** How a toast reads: done, worth a look, or failed. */
const ToastVariantSchema = Schema.Literals(["success", "warning", "error"]);

/** A host with no warning toast shows its default one instead. */
export const isWarning = Schema.is(ToastVariantSchema.pick(["warning"]));

/** A passing notice; without a title the host shows its own. */
const ToastSchema = Schema.Struct({
  description: Schema.String,
  title: Schema.optionalKey(Schema.String),
  variant: ToastVariantSchema,
});

/** The dialogs the walk needs; each resolves undefined (false for confirm) when the user backs out. */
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
  /** A path for display, such as with the home directory abbreviated. */
  path: (path: string) => string;
}

/**
 * The settings RPC, bound to the location being configured. The walk's writes always say what the file held when it was
 * read, so a file changed since is not overwritten.
 */
export const backend = (
  settings: Effect.Effect<SettingsView, SettingsError>,
  write: (
    input: Required<WriteInput>
  ) => Effect.Effect<WriteResult, SettingsError>
) => ({ settings, write });

export type Backend = ReturnType<typeof backend>;

/** A dialog or the settings RPC failed; the walk shows its message in an alert. A settings RPC rejection says why. */
export class SettingsError extends Schema.TaggedError<
  SettingsError,
  { readonly brand: unique symbol }
>()("DirectorateSettingsError", {
  message: Schema.String,
  reason: Schema.optionalKey(SettingsFailureSchema),
}) {}
