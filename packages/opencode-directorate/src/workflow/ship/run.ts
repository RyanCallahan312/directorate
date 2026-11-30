import { Schema } from "effect";

export const BootIdSchema = Schema.String.pipe(Schema.brand("BootId"));

export type BootId = typeof BootIdSchema.Type;

/** What drives a ship's run: the plugin instance's boot, its OpenCode location, and the server process. */
export const RunSchema = Schema.Struct({
  boot: BootIdSchema,
  location: Schema.String,
  pid: Schema.Finite,
});
