import { Schema } from "effect";

import { EntryIdSchema } from "#ledger/entry.ts";
import type { EntryId } from "#ledger/entry.ts";

/**
 * The optional `seal.json` field group of ready-for-verification leads: candidates the risk-budget gate streamed
 * to Compliance as they were filed, in filing order.
 */
export const StreamedLeads = Schema.Struct({
  leads: Schema.optional(Schema.Array(EntryIdSchema)),
});

export const streamedLead = (leads: typeof StreamedLeads.Type, id: EntryId) => {
  const leadsItems = leads.leads ?? [];

  return { leads: [...leadsItems, id] };
};
