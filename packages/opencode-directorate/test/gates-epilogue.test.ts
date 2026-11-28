// What follows a filing: the epilogue runs the same cleanup for both filings, tells whom its kind calls for, and is
// safe to run twice for one seal: it never fails, and it tells no one twice.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type { Plugin } from "@opencode/plugin/effect";
import { Effect } from "effect";

import {
  epilogue,
  LiaisonFiling,
  UnattendedFiling,
} from "../src/feature/report/report.ts";
import { MessageIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import { Host } from "../src/platform/platform.ts";
import type { Seal } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { Sessions } from "../src/seal/seal.ts";
import { Recovery } from "../src/workflow/review/custody.ts";
import { bareSeal } from "./fixtures.ts";
import { expectWarnings, runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const LEAD = SessionIdSchema.make("ses_lead");

/** A fresh Sessions that logs what the epilogue asks of it; `closing` fails a close when it says so. */
const recording = (closing: () => boolean = () => true) => {
  const calls: string[] = [];

  const sessions = Sessions.of({
    // SAFETY: the epilogue uses only close and notify.
    ...(Object.create(null) as Sessions["Service"]),
    close: (seal: Seal) =>
      Effect.sync(() => calls.push(`close ${seal.id}`)).pipe(
        Effect.andThen(
          closing() ? Effect.void : Effect.die(new Error("host gone"))
        )
      ),
    notify: (seal: Seal, text: string) =>
      Effect.sync(() => {
        calls.push(`notify ${seal.id}: ${text.split(":")[0]}`);
      }),
  });

  const after = epilogue({
    filed: (id) => {
      calls.push(`filed ${id}`);
    },
    recovered: (seal) =>
      Effect.sync(() => {
        calls.push(`recovered ${seal.id}`);
      }),
  });

  const run = (seal: Seal, filing: Parameters<typeof after>[2]) =>
    runPromise(
      after(seal, "# Directive", filing).pipe(
        Effect.provideService(Sessions, sessions),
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
    `filed ${seal.id}`,
    `close ${seal.id}`,
    `notify ${seal.id}: The Directorate <intervened/filed> the directive for ${seal.id} (deadline passed)`,
    `filed ${seal.id}`,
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
    `filed ${recovered.id}`,
    `close ${recovered.id}`,
    `recovered ${recovered.id}`,
    `filed ${recovered.id}`,
    `close ${recovered.id}`,
    `filed ${plain.id}`,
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
    `filed ${seal.id}`,
    `close ${seal.id}`,
    `notify ${seal.id}: The Directorate <intervened/filed> the directive for ${seal.id} (abandoned)`,
  ]);
});
