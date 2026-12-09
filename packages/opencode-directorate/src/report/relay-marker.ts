import { Option } from "effect";

import { asSealId } from "#seal/seal-id.ts";
import type { SealId } from "#seal/seal-id.ts";

/**
 * The line a Liaison ends its answer with in place of the filed Directive.
 * Compat: callers' session histories keep it, so its spelling outlives this code.
 */
export const directiveMarker = (seal: SealId) =>
  `<directorate-directive seal="${seal}" />`;

const MARKER = /<directorate-directive seal="(?<seal>[^"]+)" \/>/gu;

/** The seals whose filed Directive `text` names by marker, in order. */
export const directiveMarkers = (text: string) =>
  text
    .matchAll(MARKER)
    .flatMap((found) => Option.toArray(asSealId(found.groups?.["seal"])))
    .toArray();

/** `text` with each marker for `seal` replaced by its filed Directive, verbatim. */
export const withDirective = (text: string, seal: SealId, directive: string) =>
  text.replaceAll(directiveMarker(seal), () => directive);

/** What the Liaison hears once a Directive is filed: the marker to end with, then the Directive for reference. */
export const filedDirectiveReply = (seal: SealId, directive: string) =>
  [
    "Filed. The Directorate relays this Directive to your caller from its records, verbatim. End your answer with exactly this line, and write nothing after it:",
    directiveMarker(seal),
    "Write nothing else, unless the caller asked a direct question the Directive does not answer: then put at most two sentences before that line. Never restate, summarize, or re-type the Directive.",
    `The filed Directive, for reference:\n\n${directive}`,
  ].join("\n\n");
