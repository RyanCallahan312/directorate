import { SessionMessage } from "@opencode/schema/session-message";
import { DateTime, Effect, Schema } from "effect";
import type { Digest } from "effect/crypto";

import { warnUnlessInterrupted } from "../../platform/error.ts";
import { sha256 } from "../../platform/platform.ts";
import type { Host } from "../../platform/platform.ts";
import type { Seal } from "../../seal/record.ts";
import { SessionMarkers, SessionRouting } from "../../seal/seal.ts";

export class UnattendedFiling extends Schema.TaggedClass<
  UnattendedFiling,
  { readonly brand: unique symbol }
>()("Unattended", { reason: Schema.String }) {}

export class LiaisonFiling extends Schema.TaggedClass<
  LiaisonFiling,
  { readonly brand: unique symbol }
>()("Liaison", {}) {}

export const FilingKindSchema = Schema.Union([
  UnattendedFiling,
  LiaisonFiling,
]).pipe(Schema.toTaggedUnion("_tag"));

export type FilingKind = typeof FilingKindSchema.Type;

interface EpilogueWires {
  readonly recovered: (
    seal: Seal,
    md: string
  ) => Effect.Effect<void, never, Host | Digest.Digest>;
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

export const NoticeSchema = Schema.Literals(["unattended", "recovered"]);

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

export const epilogue = (wires: EpilogueWires) =>
  Effect.fn("Directorate.epilogue")(function* afterFiling(
    seal: Seal,
    md: string,
    filing: FilingKind
  ) {
    const markers = yield* SessionMarkers;

    yield* markers
      .close(seal)
      .pipe(
        warnUnlessInterrupted(`closing the sessions of the filed ${seal.id}`)
      );

    const noticeAfterClose = FilingKindSchema.match(filing, {
      Liaison: () =>
        seal.recovery?.ownerSession === seal.ownerSession
          ? wires.recovered(seal, md)
          : undefined,
      Unattended: ({ reason }) =>
        noticeId(seal, "unattended").pipe(
          Effect.flatMap((id) =>
            SessionRouting.use((routing) =>
              routing.notify(
                seal,
                `The Directorate <intervened/filed> the directive for ${seal.id} (${reason}):\n\n${md}`,
                id
              )
            )
          )
        ),
    });

    if (noticeAfterClose) {
      yield* noticeAfterClose.pipe(
        warnUnlessInterrupted(`telling of the filing of ${seal.id}`)
      );
    }
  });
