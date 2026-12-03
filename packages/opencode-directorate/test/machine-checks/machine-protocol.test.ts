import { afterEach } from "node:test";

import { verifyLogs } from "../logs.ts";
import "../machine-protocol/binding.ts";
import "../machine-protocol/periphery.ts";
import "../machine-protocol/review.ts";
import "../machine-protocol/ship.ts";
import "../machine-protocol/ship-producers.ts";

afterEach(verifyLogs);
