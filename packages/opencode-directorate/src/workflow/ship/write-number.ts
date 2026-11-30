import { Schema } from "effect";

export const WriteNumberSchema = Schema.Finite.pipe(
  Schema.brand("WriteNumber")
);
