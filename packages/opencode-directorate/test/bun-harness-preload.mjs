import { afterEach } from "bun:test";

import { registerHarnessAfterEach } from "./harness.ts";

registerHarnessAfterEach(afterEach);
