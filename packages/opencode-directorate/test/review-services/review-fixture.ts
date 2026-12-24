import type { Plugin } from "@opencode/plugin/effect";
import { fromPartial } from "@total-typescript/shoehorn";
import { ConfigProvider, DateTime, Effect, Layer } from "effect";

import { platformLayer } from "../../src/composition.ts";
import { Host } from "../../src/platform/platform.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { coldReviewLayer } from "../cold-prep.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { recordFixture } from "../record-fixture.ts";
import * as scratch from "../scratch.ts";

export const fixture = () => {
  const root = scratch.makeTestDir("directorate-review-");

  // SAFETY: these tests use only record and Review actor operations.
  const host = fromPartial<Plugin.Context>({
    location: { directory: root },
    session: { instructions: { entry: { list: () => Effect.succeed([]) } } },
  });

  const layer = () =>
    coldReviewLayer.pipe(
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
    const store = yield* recordFixture;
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
