// Tripwire for Station's epoch fence (plan §2.2 R4, Phase 0 spike 8): the installed `@opencode/plugin` lets a plugin
// subscribe to `location.shutdown`, the ephemeral event OpenCode publishes when it shuts a Location's services down.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import type { Plugin } from "@opencode/plugin/effect";
import { LocationEvent } from "@opencode/schema/location-event";
import { Schema } from "effect";
import type { Stream } from "effect";

import { verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

/** `true` only when `A` and `B` are the same type. */
type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

const subscribeShutdown = (host: Plugin.Context) =>
  host.event.subscribe({ types: ["location.shutdown"] });

type Shutdown = Stream.Success<ReturnType<typeof subscribeShutdown>>;

// The subscription compiles, and selects exactly the shutdown event.
const selected: Equals<Shutdown["type"], "location.shutdown"> = true;

test("a plugin can subscribe to the ephemeral location.shutdown event, which carries no data", () => {
  assert.ok(selected);
  assert.equal(LocationEvent.Shutdown.type, "location.shutdown");
  assert.equal(LocationEvent.Shutdown.durability, "ephemeral");

  const event = Schema.decodeSync(LocationEvent.Shutdown)({
    created: 1,
    data: {},
    id: LocationEvent.Shutdown.fields.id.create(),
    location: { directory: "/repo" },
    type: "location.shutdown",
  });

  assert.equal(event.location?.directory, "/repo");
  assert.deepEqual(event.data, {});
});
