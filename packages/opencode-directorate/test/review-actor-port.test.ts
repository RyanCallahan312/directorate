// The Sessions port's conformance suite against the live Review bureau: one Review actor per seal behind a Mailroom.
import { afterEach } from "node:test";

import { ConfigProvider, Layer } from "effect";

import { platformLayer } from "../src/index.ts";
import { Host } from "../src/platform/platform.ts";
import { bureauLayer } from "../src/workflow/review/review.ts";
import { verifyLogs } from "./logs.ts";
import { sessionsPortSuite } from "./sessions-port.ts";

afterEach(verifyLogs);

sessionsPortSuite("the Review bureau", (host, stateDir) =>
  bureauLayer.pipe(
    Layer.provideMerge(Layer.succeed(Host, host)),
    Layer.provideMerge(platformLayer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: stateDir })
      )
    )
  )
);
