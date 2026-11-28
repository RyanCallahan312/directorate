// The Sessions port's conformance suite against today's implementation: the lock-based door over Records.
import { afterEach } from "node:test";

import { ConfigProvider, Layer } from "effect";

import { platformLayer } from "../src/index.ts";
import { Host } from "../src/platform/platform.ts";
import { sealLayer } from "../src/seal/seal.ts";
import { verifyLogs } from "./logs.ts";
import { sessionsPortSuite } from "./sessions-port.ts";

afterEach(verifyLogs);

sessionsPortSuite("the lock-based door", (host, stateDir) =>
  sealLayer.pipe(
    Layer.provideMerge(Layer.succeed(Host, host)),
    Layer.provideMerge(platformLayer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: stateDir })
      )
    )
  )
);
