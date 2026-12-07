import { Schema } from "effect";

export const ActivationIdSchema = Schema.String.pipe(
  Schema.brand("ActivationId")
);

export type ActivationId = typeof ActivationIdSchema.Type;
