import { Option, Schema } from "effect";

const SEAL_ID_SPELLING = String.raw`directorate-\d{14}-[0-9a-f]{6}`;

export const SealIdSchema = Schema.String.check(
  Schema.isPattern(new RegExp(`^${SEAL_ID_SPELLING}$`, "u"))
).pipe(Schema.brand("SealId"));

export type SealId = typeof SealIdSchema.Type;

export const isSealId = Schema.is(SealIdSchema);

export const asSealId = Schema.decodeUnknownOption(SealIdSchema);

const WORD_BOUNDED_SEAL_ID = new RegExp(
  String.raw`\b${SEAL_ID_SPELLING}\b`,
  "u"
);

export const sealIdIn = (text: string) =>
  Option.getOrUndefined(asSealId(WORD_BOUNDED_SEAL_ID.exec(text)?.[0]));
