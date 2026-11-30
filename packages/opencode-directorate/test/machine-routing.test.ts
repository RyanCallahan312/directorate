import { afterEach } from "node:test";

import { verifyLogs } from "./logs.ts";
import "./machine-routing/activation.ts";
import "./machine-routing/binding-commit.ts";
import "./machine-routing/binding.ts";
import "./machine-routing/dispatch.ts";
import "./machine-routing/driver.test.ts";
import "./machine-routing/holding.ts";
import "./machine-routing/observer.ts";
import "./machine-routing/pump.ts";
import "./machine-routing/review-generated.ts";
import "./machine-routing/review.ts";
import "./machine-routing/ship-generated.ts";
import "./machine-routing/ship.ts";
import "./machine-routing/station.ts";

afterEach(verifyLogs);
