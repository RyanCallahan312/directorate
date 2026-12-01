import { Schema } from "effect";

export const BootIdSchema = Schema.String.pipe(Schema.brand("BootId"));

export type BootId = typeof BootIdSchema.Type;

export const RunSchema = Schema.Struct({
  boot: BootIdSchema,
  location: Schema.String,
  pid: Schema.Finite,
});
