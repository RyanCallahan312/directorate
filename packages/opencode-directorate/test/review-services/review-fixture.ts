import { onTestFinished } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Plugin } from "@opencode/plugin/effect";
import { ConfigProvider, DateTime, Effect, Layer } from "effect";

import { platformLayer } from "../../src/composition.ts";
import { Host } from "../../src/platform/platform.ts";
import { Records } from "../../src/records/records.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { reviewLayer } from "../../src/workflow/review/bureau.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";

export const fixture = () => {
  const root = mkdtempSync(path.join(tmpdir(), "directorate-review-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));

  // SAFETY: these tests use only record and Review actor operations.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: root },
    session: { instructions: { entry: { list: () => Effect.succeed([]) } } },
  });

  const layer = () =>
    reviewLayer.pipe(
      Layer.provideMerge(Layer.succeed(Host, host)),
      Layer.provideMerge(platformLayer),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: root })
        )
      )
    );

  const id = SealIdSchema.make("directorate-20260303090000-abcdef");

  const open = Effect.gen(function* open() {
    const store = yield* Records;
    const createdAt = yield* DateTime.now;

    const seal = bareSeal({
      budgetMinutes: 10,
      createdAt,
      deadline: DateTime.add(createdAt, { minutes: 10 }),
      id,
    });

    yield* store.create(
      id,
      store.commit(id, { ledger: emptyLedger, out: undefined, seal })
    );

    return seal;
  });

  return { id, layer, open };
};
