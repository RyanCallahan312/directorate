import { Schema } from "effect";

export const LeaseTokenSchema = Schema.String.pipe(Schema.brand("LeaseToken"));

export type LeaseToken = typeof LeaseTokenSchema.Type;
