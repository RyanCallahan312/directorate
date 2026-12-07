import { afterEach } from "bun:test";

import { verifyLogs } from "../logs.ts";
import "../machine-protocol/binding.ts";
import "../machine-protocol/binding-schedules.ts";
import "../machine-protocol/periphery.ts";
import "../machine-protocol/review.ts";

afterEach(verifyLogs);
