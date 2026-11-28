// The ActiveSeal port: what records needs to know about the seal a session works on, and about the reviews that have a
// live writer. Declared here, provided by seal/.
import { Context, Schema } from "effect";
import type { Effect } from "effect";

import type { SessionId } from "../platform/host-id.ts";
import type { Seal } from "../seal/record.ts";
import { SealIdSchema } from "../seal/seal-id.ts";
import type { SealId } from "../seal/seal-id.ts";

/**
 * The review could not be held still for a copy: its writer was busy or could not be reached, or its record could not be
 * read. `message` says which, in the words of the failure underneath.
 */
export class SealUnavailable extends Schema.TaggedError<
  SealUnavailable,
  { readonly brand: unique symbol }
>()("SealUnavailable", { message: Schema.String, seal: SealIdSchema }) {}

export class ActiveSeal extends Context.Service<
  ActiveSeal,
  {
    /** The unreported seal this session belongs to, if any. */
    readonly active: (sessionID: SessionId) => Effect.Effect<Seal | undefined>;
    /**
     * Whether the seal's review has a live writer now: retention leaves such a review alone. Ask right before acting: a
     * review without one may gain a writer just after.
     */
    readonly claimed: (sealId: SealId) => Effect.Effect<boolean>;
    /** The session's working directory, if the host still knows the session. */
    readonly directory: (
      sessionID: SessionId
    ) => Effect.Effect<string | undefined>;
    /**
     * Runs `body` while the review stands still: no write to it starts until `body` ends, and none is half done when it
     * starts (an unfinished pair commit is finished first), so files copied in `body` are one committed state. Keep
     * `body` to the copy: slow work (host calls, compression) belongs after it. A reported review stands still the same
     * way. Interrupting the caller interrupts `body` and frees the review. Fails with SealUnavailable when the review
     * cannot be held, and with `body`'s own errors.
     */
    readonly quiesced: <A, E, R>(
      sealId: SealId,
      body: Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | SealUnavailable, R>;
  }
>()("directorate/ActiveSeal") {}
