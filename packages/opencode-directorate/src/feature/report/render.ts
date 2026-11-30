import { Schema } from "effect";

import { Seal } from "../../seal/record.ts";
import { Ledger } from "../ledger/entry.ts";
import { Directive, DirectiveStatusSchema } from "./directive.ts";

export const ReportSchema = Schema.Struct({
  approach: Schema.optional(Schema.String),
  ledger: Ledger,
  reasons: Schema.Array(Schema.String),
  seal: Seal,
  status: DirectiveStatusSchema,
  synthesis: Schema.optional(Schema.String),
});

export const renderReport = ({
  reasons,
  status,
  ...input
}: typeof ReportSchema.Type): string =>
  Directive.make({ reasons, status }).markdown(input);
