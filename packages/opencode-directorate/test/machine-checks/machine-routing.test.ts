import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { getInitialMicrosteps } from "xstate";

import { applyCommitted } from "../../src/workflow/ship/machine/job-routing.ts";
import { shipMachine } from "../../src/workflow/ship/machine/machine.ts";
import { WriteNumberSchema } from "../../src/workflow/ship/protocol.ts";
import { verifyLogs } from "../logs.ts";
import {
  active,
  freshShip,
  shipInput,
  waiting,
} from "../machine-routing/ship-fixture.ts";
import "../machine-routing/activation.ts";
import "../machine-routing/binding-commit.ts";
import "../machine-routing/binding.ts";
import "../machine-routing/dispatch.ts";
import "../machine-routing/driver.test.ts";
import "../machine-routing/holding.ts";
import "../machine-routing/observer.ts";
import "../machine-routing/pump.ts";
import "../machine-routing/review-generated.ts";
import "../machine-routing/review.ts";
import "../machine-routing/ship-generated.ts";
import "../machine-routing/ship.ts";
import "../machine-routing/station.ts";

afterEach(verifyLogs);

test("Ship adopts only strictly newer write completions even when they arrive in reverse order", () => {
  const initial = getInitialMicrosteps(shipMachine, shipInput(freshShip)).at(
    -1
  )?.[0];

  assert.ok(initial);

  const old = {
    owned: false,
    ship: active,
    version: WriteNumberSchema.make(1),
  };

  const next = {
    owned: true,
    ship: waiting,
    version: WriteNumberSchema.make(2),
  };

  const latest = applyCommitted(initial.context, next);

  assert.equal(latest.ship, waiting);
  assert.equal(latest.version, 2);
  assert.equal(
    applyCommitted(latest, old),
    latest,
    "older write must not be adopted"
  );
  assert.equal(
    applyCommitted(latest, { ...old, version: next.version }),
    latest,
    "equal write must not be adopted"
  );
});
