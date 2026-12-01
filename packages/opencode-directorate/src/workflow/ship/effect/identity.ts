import { Context, Effect, Layer } from "effect";
import { SecureRandom } from "effect/crypto";

import {
  Host,
  hostLocationKey,
  ProcessIdentity,
} from "../../../platform/platform.ts";
import { BootIdSchema } from "../run.ts";

const make = Effect.gen(function* makeShipIdentity() {
  const host = yield* Host;
  const random = yield* SecureRandom.SecureRandom;
  const uuid = random.uuidV4();
  const boot = BootIdSchema.make(yield* uuid);
  const { pid } = yield* ProcessIdentity;

  return { run: { boot, location: hostLocationKey(host.location), pid }, uuid };
});

export class ShipIdentity extends Context.Service<
  ShipIdentity,
  Effect.Success<typeof make>
>()("directorate/ShipIdentity") {
  static readonly layer = Layer.effect(ShipIdentity, make);
}
