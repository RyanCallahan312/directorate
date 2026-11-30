import { SessionMessage } from "@opencode/schema/session-message";
import { DateTime, Effect, Schema } from "effect";
import type { Digest } from "effect/crypto";

import { recover } from "../../platform/error.ts";
import { sha256 } from "../../platform/platform.ts";
import type { Host } from "../../platform/platform.ts";
import type { Seal } from "../../seal/record.ts";
import { Sessions } from "../../seal/seal.ts";

/** Filed unattended, for `reason`: abandoned for a new review, or past the deadline and its grace period. */
export class UnattendedFiling extends Schema.TaggedClass<
  UnattendedFiling,
  { readonly brand: unique symbol }
>()("Unattended", { reason: Schema.String }) {}

/** Filed by the Liaison's directorate_report. */
export class LiaisonFiling extends Schema.TaggedClass<
  LiaisonFiling,
  { readonly brand: unique symbol }
>()("Liaison", {}) {}

/** What kind of filing reported a seal, which decides whom the epilogue tells. */
export const FilingKindSchema = Schema.Union([
  UnattendedFiling,
  LiaisonFiling,
]).pipe(Schema.toTaggedUnion("_tag"));

export type FilingKind = typeof FilingKindSchema.Type;

/** The wire the epilogue reports through: `recovered` tells the caller of a review its actor woke that the Liaison filed it. */
interface EpilogueWires {
  readonly recovered: (
    seal: Seal,
    md: string
  ) => Effect.Effect<void, never, Host | Digest.Digest>;
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Which notice a filing sends: the owner's of an unattended filing, or the caller's of a recovered review. */
export const NoticeSchema = Schema.Literals(["unattended", "recovered"]);

/**
 * The host message id of `notice` for the filed `seal`, the same every time it is derived: an ascending id at the
 * filing's time, its random part a hash of the seal and the notice. The host admits a message id once, so a notice sent
 * again, by a reload that runs the epilogue again, is the one already queued or shown.
 */
export const noticeId = Effect.fnUntraced(function* noticeId(
  seal: Seal,
  notice: typeof NoticeSchema.Type
) {
  const at = BigInt(
    seal.reportedAt ? DateTime.toEpochMillis(seal.reportedAt) : 0
  );

  const time = (at * 0x10_00n + 1n).toString(16).padStart(12, "0").slice(-12);
  const digest = yield* sha256(`${seal.id}:${notice}`);

  const random = Array.from({ length: 14 }, (_, index) =>
    BASE62.charAt(
      Number.parseInt(digest.slice(index * 2, index * 2 + 2), 16) % 62
    )
  ).join("");

  return SessionMessage.ID.make(`msg_${time}${random}`);
});

/**
 * What follows a filing once the door has saved it, in order: the review's sessions close (running children stop,
 * bindings and the seal marker go), and then the notice its kind calls for: the owner hears of an unattended filing; the
 * caller of a recovered review hears the Liaison filed it. Safe to run twice for one seal: closing again changes nothing,
 * and each notice carries one host message id (`noticeId`), which the host admits once. Never fails: each step's failure
 * is logged and the next step still runs, and nothing here reopens the seal.
 */
export const epilogue = (wires: EpilogueWires) =>
  Effect.fn("Directorate.epilogue")(function* afterFiling(
    seal: Seal,
    md: string,
    filing: FilingKind
  ) {
    const sessions = yield* Sessions;

    yield* sessions
      .close(seal)
      .pipe(recover(`closing the sessions of the filed ${seal.id}`));

    const notice = FilingKindSchema.match(filing, {
      Liaison: () =>
        seal.recovery?.ownerSession === seal.ownerSession
          ? wires.recovered(seal, md)
          : undefined,
      Unattended: ({ reason }) =>
        noticeId(seal, "unattended").pipe(
          Effect.flatMap((id) =>
            sessions.notify(
              seal,
              `The Directorate <intervened/filed> the directive for ${seal.id} (${reason}):\n\n${md}`,
              id
            )
          )
        ),
    });

    if (notice) {
      yield* notice.pipe(recover(`telling of the filing of ${seal.id}`));
    }
  });
