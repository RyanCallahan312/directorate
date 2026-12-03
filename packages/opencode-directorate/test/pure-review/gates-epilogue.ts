// What follows a filing: the epilogue runs the same cleanup for both filings, tells whom its kind calls for, and is
// safe to run twice for one seal: it never fails, and it tells no one twice (each notice carries one host message id,
// which the host admits once).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, test } from "node:test";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type { Plugin } from "@opencode/plugin/effect";
import { DateTime, Effect, Layer } from "effect";

import {
  epilogue,
  LiaisonFiling,
  noticeId,
  UnattendedFiling,
} from "../../src/feature/report/report.ts";
import {
  MessageIdSchema,
  SessionIdSchema,
} from "../../src/platform/host-id.ts";
import { Host } from "../../src/platform/platform.ts";
import type { Seal } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { SessionMarkers, SessionRouting } from "../../src/seal/seal.ts";
import { Recovery } from "../../src/workflow/review/custody.ts";
import { bareSeal } from "../fixtures.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const LEAD = SessionIdSchema.make("ses_lead");

test("the notice ID is derived from persisted filing time, seal and notice kind", async () => {
  const timestamp = 1_767_225_600_123;

  const seal = bareSeal({
    id: SealIdSchema.make("directorate-20260101000000-e91a01"),
    reportedAt: DateTime.makeUnsafe(timestamp),
  });

  const base62 =
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

  const prefix = (BigInt(timestamp) * 4096n + 1n).toString(16).slice(-12);

  await runPromise(
    Effect.all(
      (["recovered", "unattended"] as const).map((kind) =>
        Effect.gen(function* compareNotice() {
          const digest = createHash("sha256")
            .update(`${seal.id}:${kind}`)
            .digest();

          const suffix = [...digest.subarray(0, 14)]
            .map((byte) => base62.charAt(byte % 62))
            .join("");

          const first = yield* noticeId(seal, kind);
          assert.equal(first, `msg_${prefix}${suffix}`);
          assert.equal(yield* noticeId(seal, kind), first);
        })
      )
    ).pipe(Effect.provide(NodeCrypto.layer))
  );
});

/**
 * Markers and routing that log what the epilogue asks of it, and a host that admits each notice's message id once (a
 * notice sent again under an admitted id shows nothing new); `closing` fails a close when it says so.
 */
const recording = (closing: () => boolean = () => true) => {
  const calls: string[] = [];
  const admitted = new Set<string>();

  /** Logs `call` if the host admits `id` now: the first time it sees it. */
  const once = (id: string | undefined, call: string) =>
    Effect.sync(() => {
      if (id === undefined || !admitted.has(id)) {
        calls.push(call);
      }

      if (id !== undefined) {
        admitted.add(id);
      }
    });

  const markers = Layer.mock(SessionMarkers, {
    close: (seal: Seal) =>
      Effect.sync(() => calls.push(`close ${seal.id}`)).pipe(
        Effect.andThen(
          closing() ? Effect.void : Effect.die(new Error("host gone"))
        )
      ),
  });

  const routing = Layer.mock(SessionRouting, {
    notify: (seal: Seal, text: string, id?: string) =>
      once(id, `notify ${seal.id}: ${text.split(":")[0]}`),
  });

  const after = epilogue({
    recovered: (seal) =>
      noticeId(seal, "recovered").pipe(
        Effect.flatMap((id) => once(id, `recovered ${seal.id}`))
      ),
  });

  const run = (seal: Seal, filing: Parameters<typeof after>[2]) =>
    runPromise(
      after(seal, "# Directive", filing).pipe(
        Effect.provide(Layer.merge(markers, routing)),
        // SAFETY: the recorded `recovered` never reads the host.
        Effect.provideService(Host, Object.create(null) as Plugin.Context),
        // A notice's host message id hashes the seal.
        Effect.provide(NodeCrypto.layer)
      )
    );

  return { calls, run };
};

test("an unattended filing's epilogue closes the review and tells the owner once, however often it runs", async () => {
  const seal = bareSeal({
    id: SealIdSchema.make("directorate-20260101000000-e91a01"),
  });

  const { calls, run } = recording();
  const auto = UnattendedFiling.make({ reason: "deadline passed" });

  await run(seal, auto);
  await run(seal, auto);

  assert.deepEqual(calls, [
    `close ${seal.id}`,
    `notify ${seal.id}: The Directorate <intervened/filed> the directive for ${seal.id} (deadline passed)`,
    `close ${seal.id}`,
  ]);
});

test("the Liaison's epilogue tells the caller of a recovered review once, and no one otherwise", async () => {
  const recovered = bareSeal({
    id: SealIdSchema.make("directorate-20260101000000-e91a02"),
    recovery: Recovery.make({
      id: MessageIdSchema.make("msg_wake"),
      ownerSession: LEAD,
    }),
  });

  const plain = bareSeal({
    id: SealIdSchema.make("directorate-20260101000000-e91a03"),
  });

  const { calls, run } = recording();
  const liaison = LiaisonFiling.make({});

  await run(recovered, liaison);
  await run(recovered, liaison);
  await run(plain, liaison);

  assert.deepEqual(calls, [
    `close ${recovered.id}`,
    `recovered ${recovered.id}`,
    `close ${recovered.id}`,
    `close ${plain.id}`,
  ]);
});

test("a failing step is logged and the epilogue goes on: it never fails", async () => {
  const seal = bareSeal({
    id: SealIdSchema.make("directorate-20260101000000-e91a04"),
  });

  const { calls, run } = recording(() => false);

  expectWarnings(/closing the sessions of the filed \S+: [\s\S]*host gone/u);
  await run(seal, UnattendedFiling.make({ reason: "abandoned" }));

  assert.deepEqual(calls, [
    `close ${seal.id}`,
    `notify ${seal.id}: The Directorate <intervened/filed> the directive for ${seal.id} (abandoned)`,
  ]);
});
