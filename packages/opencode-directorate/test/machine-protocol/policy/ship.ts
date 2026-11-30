import assert from "node:assert/strict";
import { test } from "node:test";

import { Schema } from "effect";

import { Directive } from "../../../src/feature/report/directive.ts";
import { ShipIdSchema } from "../../../src/workflow/review/ship-link.ts";
import { StepSchema } from "../../../src/workflow/ship/state.ts";
import {
  decideShip,
  ShipDecisionSchema,
} from "../../../src/workflow/ship/step.ts";
import { bareSeal, emptyLedger } from "../../fixtures.ts";
import { at, region } from "./fixtures.ts";

test("Ship: named decision witnesses match exhaustively and Proceed carries the right step", () => {
  const progress = {
    id: ShipIdSchema.make("8e651aab-1f61-43d4-8a2d-9890bdb86d2b"),
    request: "review this change",
    reviewsAtResume: 0,
    rounds: 0,
  };

  const open = bareSeal({ regions: [region(true)] });

  const reported = bareSeal({
    ...open,
    directive: Directive.make({ reasons: [], status: "complete" }),
    reportedAt: at(1),
  });

  const evidence = {
    fingerprint: reported.fingerprint,
    ledger: emptyLedger,
    reviews: 1,
    seal: reported,
  };

  const cases = [
    [{ reviews: 0 }, ["review"]],
    [{ reviews: 1, seal: open }, ["resume", open.id]],
    [
      { ...evidence, fingerprint: "changed" },
      ["recheck", reported.id, "changed"],
    ],
    [{ error: "observation unavailable", reviews: 0 }, ["pause"]],
    [evidence, ["conclude"]],
  ] as const;

  for (const [observation, expected] of cases) {
    const decision = decideShip(progress, observation);
    assert.ok(
      Schema.is(ShipDecisionSchema)(decision),
      "Ship witness returns a valid Decision"
    );

    const observed = ShipDecisionSchema.match(decision, {
      Conclude: () => ["conclude"],
      Pause: () => ["pause"],
      Proceed: ({ step }) =>
        StepSchema.match(step, {
          Finish: () => ["finish"],
          Fix: ({ seal }) => ["fix", seal],
          Recheck: ({ fingerprint, seal }) => ["recheck", seal, fingerprint],
          Resume: ({ seal }) => ["resume", seal],
          Review: () => ["review"],
        }),
    });

    assert.deepEqual(
      observed,
      expected,
      "Ship decision witness includes the semantic step"
    );
  }
});
